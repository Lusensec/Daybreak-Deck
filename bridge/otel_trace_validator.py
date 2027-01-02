"""OpenTelemetry 链路完整性校验器：纯函数、零第三方依赖、不导入业务模块。

输入为 `bridge.otel_tracing.span_to_record()` 归一化后的 span 记录列表，
按 spec §5 的 V1–V15 规则校验父子关系、时间顺序、属性完整性、异常事件唯一性、
脱敏与重复上报；同时提供 `build_span_tree()` 供测试诊断。
"""
from __future__ import annotations

import re
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Sequence

_TRACE_ID_RE = re.compile(r"^[0-9a-f]{32}$")
_SPAN_ID_RE = re.compile(r"^[0-9a-f]{16}$")
_AGENT_NAME_RE = re.compile(r"^invoke_agent( |$)")
_MODEL_NAME_RE = re.compile(r"^chat( |$)")
_TOOL_NAME_RE = re.compile(r"^execute_tool( |$)")
_ISO_SUFFIX_Z = "Z"

# V14 脱敏扫描模式
_SECRET_KEY_RE = re.compile(
    r"api_key|apikey|access_token|refresh_token|(?<![a-z])token(?![a-z])"
    r"|secret|password|passwd|authorization|cookie|credential|private_key",
    re.IGNORECASE,
)
_BEARER_LEAK_RE = re.compile(
    r"(?i)\bBearer\s+(?!\*\*\*)([A-Za-z0-9._\-+/=]{4,})")
_SK_LEAK_RE = re.compile(r"\bsk-[A-Za-z0-9_\-]{8,}")
_DATA_IMAGE_LEAK_RE = re.compile(
    r"data:image/[^;,\s]+;base64,[A-Za-z0-9+/=]{40,}")
_LONG_BASE64_LEAK_RE = re.compile(r"[A-Za-z0-9+/]{160,}={0,2}")
_URL_USERINFO_LEAK_RE = re.compile(r"https?://[^/\s:@]+:[^/\s@]+@")
# 摘要 JSON 字符串中内嵌的明文敏感键值（如 {"api_key":"xxx"}）
_EMBEDDED_SECRET_RE = re.compile(
    r'"(?:api_key|apikey|access_token|refresh_token|token|secret|password'
    r'|passwd|authorization|cookie|credential|private_key)"\s*:\s*"([^"]*)"',
    re.IGNORECASE,
)

_INPUT_SUMMARY_LIMIT = 512
_ERROR_MESSAGE_LIMIT = 512
_OUTPUT_SUMMARY_LIMIT = 256
_TIMESTAMP_TOLERANCE_NS = 2_000_000  # 2ms 毫秒舍入误差

_INT_ATTRS = (
    "daybreak.depth",
    "daybreak.agent.depth",
    "daybreak.agent.max_steps",
    "daybreak.agent.rounds",
    "daybreak.agent.steps.count",
    "daybreak.agent.tool_calls.count",
    "daybreak.agent.tool_errors.count",
    "daybreak.agent.tools.count",
    "daybreak.llm.round",
    "daybreak.llm.attempt",
    "daybreak.llm.tools.count",
    "daybreak.llm.tool_calls.count",
    "daybreak.llm.input_tokens",
    "daybreak.llm.output_tokens",
    "daybreak.messages.count",
    "daybreak.input.chars",
    "daybreak.output.chars",
    "daybreak.tool.round",
    "gen_ai.usage.input_tokens",
    "gen_ai.usage.output_tokens",
)
_BOOL_ATTRS = (
    "daybreak.llm.stream",
    "daybreak.llm.retryable",
    "daybreak.tool.subagent",
    "daybreak.tool.denied",
    "daybreak.tool.short_circuited",
    "daybreak.agent.truncated",
)


@dataclass
class ValidationResult:
    """校验结果：errors 为空即通过。"""

    errors: list[str] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)

    @property
    def ok(self) -> bool:
        return not self.errors


# ============================ 记录读取辅助 ============================

def _attrs(rec: dict) -> dict:
    value = rec.get("attributes")
    return value if isinstance(value, dict) else {}


def _status_code(rec: dict) -> str:
    status = rec.get("status")
    if isinstance(status, dict):
        code = status.get("code")
    else:
        code = status
    if code is None:
        return "UNSET"
    if hasattr(code, "name"):
        code = code.name
    text = str(code).strip()
    if "." in text:
        text = text.split(".")[-1]
    text = text.upper()
    if text in ("OK", "ERROR", "UNSET"):
        return text
    return "UNSET"


def _start_ns(rec: dict) -> int | None:
    value = rec.get("start_time")
    if value is None:
        value = rec.get("start_time_unix_nano")
    return _valid_ns(value)


def _end_ns(rec: dict) -> int | None:
    value = rec.get("end_time")
    if value is None:
        value = rec.get("end_time_unix_nano")
    return _valid_ns(value)


def _valid_ns(value: Any) -> int | None:
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, int):
        return value if value > 0 else None
    if isinstance(value, float) and value.is_integer():
        ival = int(value)
        return ival if ival > 0 else None
    return None


def _parse_iso_ns(value: Any) -> int | None:
    if not isinstance(value, str):
        return None
    text = value.strip()
    if not text:
        return None
    if text.endswith(_ISO_SUFFIX_Z):
        text = text[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(text)
    except Exception:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    epoch = datetime(1970, 1, 1, tzinfo=timezone.utc)
    delta = dt - epoch
    return ((delta.days * 86400 + delta.seconds) * 1_000_000_000
            + delta.microseconds * 1000)


def _is_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _is_bool(value: Any) -> bool:
    return isinstance(value, bool)


def _call_type(rec: dict) -> str:
    return str(_attrs(rec).get("daybreak.call.type") or "")


def _parent_id(rec: dict) -> str:
    value = rec.get("parent_span_id")
    return str(value) if value else ""


def _span_id(rec: dict) -> str:
    return str(rec.get("span_id") or "")


def _trace_id(rec: dict) -> str:
    return str(rec.get("trace_id") or "")


# ============================ 校验主入口 ============================

def validate_trace_records(
    records: Sequence[dict],
    *,
    allow_external_parents: bool = False,
) -> ValidationResult:
    """校验归一化 span 记录列表，返回 ValidationResult(errors, warnings)。"""
    errors: list[str] = []
    warnings: list[str] = []
    recs = [r for r in (records or []) if isinstance(r, dict)]

    # ---- 基础索引 ----
    by_span: dict[str, dict] = {}
    by_trace: dict[str, list[dict]] = {}
    seen_span: dict[str, int] = {}
    seen_call: dict[str, int] = {}

    for idx, rec in enumerate(recs):
        sid = _span_id(rec)
        tid = _trace_id(rec)
        attrs = _attrs(rec)
        # V1 唯一性：span_id / daybreak.call.id
        if sid:
            seen_span[sid] = seen_span.get(sid, 0) + 1
            if seen_span[sid] == 2:
                errors.append(f"V1: duplicate span_id {sid}")
            elif seen_span[sid] > 2:
                errors.append(f"V1: duplicate span_id {sid} (x{seen_span[sid]})")
            if sid not in by_span:
                by_span[sid] = rec
        else:
            errors.append(f"V1: record#{idx} missing span_id")
        call_id = attrs.get("daybreak.call.id")
        if isinstance(call_id, str) and call_id:
            seen_call[call_id] = seen_call.get(call_id, 0) + 1
            if seen_call[call_id] == 2:
                errors.append(f"V1: duplicate daybreak.call.id {call_id}")
            elif seen_call[call_id] > 2:
                errors.append(
                    f"V1: duplicate daybreak.call.id {call_id} (x{seen_call[call_id]})")
        by_trace.setdefault(tid, []).append(rec)

    # ---- V2 标识格式与基础时间 ----
    for idx, rec in enumerate(recs):
        sid = _span_id(rec)
        tid = _trace_id(rec)
        pid = _parent_id(rec)
        if not _TRACE_ID_RE.match(tid):
            errors.append(f"V2: invalid trace_id '{tid}' on span {sid or idx}")
        if not _SPAN_ID_RE.match(sid):
            errors.append(f"V2: invalid span_id '{sid}' on record#{idx}")
        if pid and not _SPAN_ID_RE.match(pid):
            errors.append(f"V2: invalid parent_span_id '{pid}' on span {sid or idx}")
        start = _start_ns(rec)
        end = _end_ns(rec)
        if start is None:
            errors.append(f"V2: invalid start_time on span {sid or idx}")
        if end is None:
            errors.append(f"V2: invalid end_time on span {sid or idx}")
        if start is not None and end is not None and start > end:
            errors.append(
                f"V2: start_time > end_time on span {sid or idx}")

    # ---- V3 父存在 / 同 trace / 无环 ----
    missing_parent: list[dict] = []
    external_allowed_ids: set[str] = set()
    for rec in recs:
        sid = _span_id(rec)
        pid = _parent_id(rec)
        if not pid:
            continue
        parent = by_span.get(pid)
        if parent is None:
            missing_parent.append(rec)
            continue
        if _trace_id(parent) != _trace_id(rec):
            errors.append(
                f"V3: span {sid} parent {pid} belongs to different trace "
                f"({_trace_id(rec)} vs {_trace_id(parent)})")
        # 环检测：沿父链上溯，若回到自身或重复访问即成环
        seen_chain = {sid}
        cursor = pid
        while cursor:
            if cursor in seen_chain:
                errors.append(
                    f"V3: cycle detected in parent chain of span {sid}")
                break
            seen_chain.add(cursor)
            node = by_span.get(cursor)
            if node is None:
                break
            cursor = _parent_id(node)

    if missing_parent:
        if allow_external_parents:
            # 每个 trace 仅允许唯一顶层根带外部父
            per_trace: dict[str, list[dict]] = {}
            for rec in missing_parent:
                per_trace.setdefault(_trace_id(rec), []).append(rec)
            for tid, group in per_trace.items():
                if len(group) == 1:
                    external_allowed_ids.add(_span_id(group[0]))
                else:
                    for rec in group:
                        errors.append(
                            f"V3: missing parent span {_parent_id(rec)} "
                            f"for span {_span_id(rec)} (multiple external roots in trace {tid})")
        else:
            for rec in missing_parent:
                errors.append(
                    f"V3: missing parent span {_parent_id(rec)} "
                    f"for span {_span_id(rec)}")

    # ---- V4 每个 trace 恰好一个根 ----
    for tid, group in by_trace.items():
        roots: list[dict] = []
        for rec in group:
            pid = _parent_id(rec)
            if not pid:
                roots.append(rec)
            elif allow_external_parents and _span_id(rec) in external_allowed_ids:
                roots.append(rec)
        if not roots:
            errors.append(f"V4: trace {tid} has no root span")
        elif len(roots) > 1:
            root_ids = ", ".join(_span_id(r) for r in roots)
            errors.append(f"V4: trace {tid} has {len(roots)} root spans ({root_ids})")

    # 预构建直接子节点索引
    children_by_parent: dict[str, list[dict]] = {}
    for rec in recs:
        pid = _parent_id(rec)
        if pid:
            children_by_parent.setdefault(pid, []).append(rec)

    # ---- V5 Span 类型/名称/kind/operation ----
    for rec in recs:
        sid = _span_id(rec)
        attrs = _attrs(rec)
        ctype = str(attrs.get("daybreak.call.type") or "")
        name = str(rec.get("name") or "")
        kind = str(rec.get("kind") or "").upper()
        op = attrs.get("gen_ai.operation.name")
        if ctype == "agent":
            if not _AGENT_NAME_RE.match(name):
                errors.append(
                    f"V5: agent span {sid} name '{name}' must match invoke_agent")
            if kind != "INTERNAL":
                errors.append(
                    f"V5: agent span {sid} kind '{kind}' must be INTERNAL")
            if op is not None and str(op) != "invoke_agent":
                errors.append(
                    f"V5: agent span {sid} operation '{op}' must be invoke_agent")
        elif ctype == "model":
            if not _MODEL_NAME_RE.match(name):
                errors.append(
                    f"V5: model span {sid} name '{name}' must match chat")
            if kind != "CLIENT":
                errors.append(
                    f"V5: model span {sid} kind '{kind}' must be CLIENT")
            if str(op or "") != "chat":
                errors.append(
                    f"V5: model span {sid} gen_ai.operation.name must be chat")
        elif ctype == "tool":
            if not _TOOL_NAME_RE.match(name):
                errors.append(
                    f"V5: tool span {sid} name '{name}' must match execute_tool")
            if kind != "INTERNAL":
                errors.append(
                    f"V5: tool span {sid} kind '{kind}' must be INTERNAL")
            if str(op or "") != "execute_tool":
                errors.append(
                    f"V5: tool span {sid} gen_ai.operation.name must be execute_tool")
        elif ctype:
            errors.append(
                f"V5: span {sid} unknown daybreak.call.type '{ctype}'")

    # ---- V6 Agent 根规则 / 嵌套深度 ----
    def _nearest_agent_ancestor(rec: dict) -> dict | None:
        cursor = _parent_id(rec)
        seen: set[str] = set()
        while cursor and cursor not in seen:
            seen.add(cursor)
            node = by_span.get(cursor)
            if node is None:
                return None
            if _call_type(node) == "agent":
                return node
            cursor = _parent_id(node)
        return None

    for rec in recs:
        if _call_type(rec) != "agent":
            continue
        sid = _span_id(rec)
        attrs = _attrs(rec)
        depth = attrs.get("daybreak.depth")
        pid = _parent_id(rec)
        parent = by_span.get(pid) if pid else None
        is_effective_root = (not pid) or (allow_external_parents
                                          and sid in external_allowed_ids)
        if is_effective_root:
            if depth != 0 or isinstance(depth, bool):
                errors.append(
                    f"V6: root agent span {sid} depth must be 0 (got {depth!r})")
            continue
        if parent is None:
            # 父缺失已在 V3 报告
            continue
        if _call_type(parent) != "tool":
            errors.append(
                f"V6: nested agent span {sid} parent must be tool span "
                f"(got {_call_type(parent) or 'unknown'})")
            continue
        ancestor = _nearest_agent_ancestor(rec)
        if ancestor is None:
            errors.append(
                f"V6: nested agent span {sid} has no agent ancestor")
            continue
        anc_depth = _attrs(ancestor).get("daybreak.depth")
        if not _is_int(anc_depth):
            errors.append(
                f"V6: agent ancestor {_span_id(ancestor)} depth invalid")
            continue
        expected = anc_depth + 1
        if not _is_int(depth) or depth != expected:
            errors.append(
                f"V6: nested agent span {sid} depth {depth!r} != expected {expected}")
        agent_depth = attrs.get("daybreak.agent.depth")
        if agent_depth is not None and (
                not _is_int(agent_depth) or agent_depth != expected):
            errors.append(
                f"V6: nested agent span {sid} daybreak.agent.depth "
                f"{agent_depth!r} != expected {expected}")

    # ---- V7 模型父规则 / round、attempt / 时间包含 ----
    attempt_groups: dict[tuple[str, str, int], list[tuple[int, dict]]] = {}
    for rec in recs:
        if _call_type(rec) != "model":
            continue
        sid = _span_id(rec)
        attrs = _attrs(rec)
        pid = _parent_id(rec)
        parent = by_span.get(pid) if pid else None
        round_no = attrs.get("daybreak.llm.round")
        attempt = attrs.get("daybreak.llm.attempt")
        if not _is_int(attempt) or attempt < 1:
            errors.append(
                f"V7: model span {sid} attempt must be int >= 1 (got {attempt!r})")
        if pid:
            if parent is None:
                if not (allow_external_parents and sid in external_allowed_ids):
                    errors.append(
                        f"V7: model span {sid} parent {pid} missing")
                else:
                    # 外部父：允许作为独立根
                    pass
            else:
                if _call_type(parent) != "agent":
                    errors.append(
                        f"V7: model span {sid} parent must be agent span "
                        f"(got {_call_type(parent) or 'unknown'})")
                if _trace_id(parent) != _trace_id(rec):
                    errors.append(
                        f"V7: model span {sid} parent trace mismatch")
                if not _is_int(round_no) or round_no < 1:
                    errors.append(
                        f"V7: agent-internal model span {sid} round must be int >= 1 "
                        f"(got {round_no!r})")
                p_start = _start_ns(parent)
                p_end = _end_ns(parent)
                m_start = _start_ns(rec)
                m_end = _end_ns(rec)
                if None not in (p_start, p_end, m_start, m_end):
                    if m_start < p_start or m_end > p_end:
                        errors.append(
                            f"V7: model span {sid} time not contained in parent agent {pid}")
        else:
            # 独立模型 span 允许为根；round 允许 0
            if not _is_int(round_no) or round_no < 0:
                errors.append(
                    f"V7: standalone model span {sid} round invalid ({round_no!r})")
        if _is_int(attempt) and _is_int(round_no):
            key = (_trace_id(rec), pid, round_no)
            attempt_groups.setdefault(key, []).append((attempt, rec))

    for (_tid, pid, round_no), items in attempt_groups.items():
        counts: dict[int, int] = {}
        for attempt, _ in items:
            counts[attempt] = counts.get(attempt, 0) + 1
        for attempt, cnt in counts.items():
            if cnt > 1:
                errors.append(
                    f"V7: duplicate attempt {attempt} for parent {pid or '(root)'} "
                    f"round {round_no} (x{cnt})")

    # ---- V8 工具父规则 ----
    for rec in recs:
        if _call_type(rec) != "tool":
            continue
        sid = _span_id(rec)
        attrs = _attrs(rec)
        pid = _parent_id(rec)
        if not pid:
            errors.append(f"V8: tool span {sid} must not be root (needs model parent)")
            continue
        parent = by_span.get(pid)
        if parent is None:
            errors.append(f"V8: tool span {sid} parent model {pid} missing")
            continue
        p_attrs = _attrs(parent)
        if _call_type(parent) != "model":
            errors.append(
                f"V8: tool span {sid} parent must be model span "
                f"(got {_call_type(parent) or 'unknown'})")
            continue
        if _trace_id(parent) != _trace_id(rec):
            errors.append(f"V8: tool span {sid} parent trace mismatch")
        p_round = p_attrs.get("daybreak.llm.round")
        t_round = attrs.get("daybreak.tool.round")
        if p_round != t_round:
            errors.append(
                f"V8: tool span {sid} round {t_round!r} != parent model round {p_round!r}")
        if str(p_attrs.get("daybreak.status") or "") != "ok":
            errors.append(
                f"V8: tool span {sid} parent model {pid} status is not ok "
                f"({p_attrs.get('daybreak.status')!r})")

    # ---- V9 模型 → 工具数量一致性 ----
    for rec in recs:
        if _call_type(rec) != "model":
            continue
        sid = _span_id(rec)
        attrs = _attrs(rec)
        child_tools = [c for c in children_by_parent.get(sid, [])
                       if _call_type(c) == "tool"]
        status = str(attrs.get("daybreak.status") or "")
        tc_raw = attrs.get("daybreak.llm.tool_calls.count")
        tc = tc_raw if _is_int(tc_raw) and tc_raw >= 0 else None
        if status == "error":
            if child_tools:
                errors.append(
                    f"V9: failed model span {sid} must not have tool children "
                    f"(found {len(child_tools)})")
            continue
        if tc is None:
            if child_tools:
                errors.append(
                    f"V9: model span {sid} has {len(child_tools)} tool children "
                    f"but tool_calls.count is missing")
            continue
        if tc > 0:
            if len(child_tools) != tc:
                errors.append(
                    f"V9: model span {sid} tool children {len(child_tools)} "
                    f"!= tool_calls.count {tc}")
        else:
            if child_tools:
                errors.append(
                    f"V9: model span {sid} has no tool_calls but "
                    f"{len(child_tools)} tool children")

    # ---- V10 重试规则 ----
    for (_tid, pid, round_no), items in attempt_groups.items():
        ordered = sorted(items, key=lambda pair: pair[0])
        attempts = [pair[0] for pair in ordered]
        if attempts != list(range(1, len(attempts) + 1)):
            errors.append(
                f"V10: attempts for parent {pid or '(root)'} round {round_no} "
                f"not consecutive from 1: {attempts}")
        ok_index = None
        for idx, (attempt, rec) in enumerate(ordered):
            if str(_attrs(rec).get("daybreak.status") or "") == "ok":
                ok_index = idx
                break
        if ok_index is not None and ok_index < len(ordered) - 1:
            later = [a for a, _ in ordered[ok_index + 1:]]
            errors.append(
                f"V10: model span after successful attempt in round {round_no} "
                f"(success attempt {ordered[ok_index][0]}, later {later})")

    # ---- V11 时间规则 ----
    for rec in recs:
        pid = _parent_id(rec)
        if not pid:
            continue
        parent = by_span.get(pid)
        if parent is None:
            continue
        c_start = _start_ns(rec)
        c_end = _end_ns(rec)
        p_start = _start_ns(parent)
        p_end = _end_ns(parent)
        if None in (c_start, c_end, p_start, p_end):
            continue
        sid = _span_id(rec)
        if _call_type(rec) == "tool" and _call_type(parent) == "model":
            # 模型 → 工具为跨阶段因果父子：允许 tool.start >= model.end
            if c_start < p_start:
                errors.append(
                    f"V11: tool span {sid} starts before parent model {pid}")
            ancestor = _nearest_agent_ancestor(parent)
            if ancestor is not None:
                a_end = _end_ns(ancestor)
                if a_end is not None and c_end > a_end:
                    errors.append(
                        f"V11: tool span {sid} ends after agent ancestor "
                        f"{_span_id(ancestor)}")
            continue
        if p_start > c_start or c_end > p_end:
            errors.append(
                f"V11: child span {sid} time outside parent {pid}")

    # ---- V12 属性完整性 / 类型 / 长度 / 时间戳一致性 ----
    common_required = (
        "daybreak.call.id",
        "daybreak.call.type",
        "daybreak.call.target",
        "daybreak.input.summary",
        "daybreak.timestamp.start",
        "daybreak.timestamp.end",
        "daybreak.status",
        "daybreak.depth",
    )
    for rec in recs:
        sid = _span_id(rec)
        attrs = _attrs(rec)
        ctype = str(attrs.get("daybreak.call.type") or "")
        for key in common_required:
            if key not in attrs or attrs.get(key) in (None, ""):
                errors.append(f"V12: span {sid} missing required attribute {key}")
        depth = attrs.get("daybreak.depth")
        if "daybreak.depth" in attrs and (
                not _is_int(depth) or depth < 0):
            errors.append(
                f"V12: span {sid} daybreak.depth must be non-negative int "
                f"(got {depth!r})")

        # 类型校验（仅检查已出现字段）
        for key in _INT_ATTRS:
            if key in attrs and attrs.get(key) is not None and not _is_int(attrs.get(key)):
                errors.append(
                    f"V12: span {sid} attribute {key} must be int "
                    f"(got {type(attrs.get(key)).__name__})")
        for key in _BOOL_ATTRS:
            if key in attrs and attrs.get(key) is not None and not _is_bool(attrs.get(key)):
                errors.append(
                    f"V12: span {sid} attribute {key} must be bool "
                    f"(got {type(attrs.get(key)).__name__})")

        # 模型必需字段
        if ctype == "model":
            if str(attrs.get("gen_ai.operation.name") or "") != "chat":
                errors.append(
                    f"V12: model span {sid} missing/invalid gen_ai.operation.name")
            req_model = attrs.get("gen_ai.request.model")
            if not isinstance(req_model, str) or not req_model.strip():
                errors.append(
                    f"V12: model span {sid} missing gen_ai.request.model")
            if "daybreak.llm.round" not in attrs or not _is_int(attrs.get("daybreak.llm.round")):
                errors.append(
                    f"V12: model span {sid} missing/invalid daybreak.llm.round")
            if "daybreak.llm.attempt" not in attrs or not _is_int(attrs.get("daybreak.llm.attempt")):
                errors.append(
                    f"V12: model span {sid} missing/invalid daybreak.llm.attempt")
            if "daybreak.llm.stream" not in attrs or not _is_bool(attrs.get("daybreak.llm.stream")):
                errors.append(
                    f"V12: model span {sid} missing/invalid daybreak.llm.stream")
        # 工具必需字段
        if ctype == "tool":
            if str(attrs.get("gen_ai.operation.name") or "") != "execute_tool":
                errors.append(
                    f"V12: tool span {sid} missing/invalid gen_ai.operation.name")
            if not isinstance(attrs.get("daybreak.tool.kind"), str) \
                    or not str(attrs.get("daybreak.tool.kind") or "").strip():
                errors.append(
                    f"V12: tool span {sid} missing daybreak.tool.kind")
            if "daybreak.tool.round" not in attrs or not _is_int(attrs.get("daybreak.tool.round")):
                errors.append(
                    f"V12: tool span {sid} missing/invalid daybreak.tool.round")
        # 长度限制
        input_summary = attrs.get("daybreak.input.summary")
        if isinstance(input_summary, str) and len(input_summary) > _INPUT_SUMMARY_LIMIT:
            errors.append(
                f"V12: span {sid} daybreak.input.summary length "
                f"{len(input_summary)} > {_INPUT_SUMMARY_LIMIT}")
        output_summary = attrs.get("daybreak.output.summary")
        if isinstance(output_summary, str) and len(output_summary) > _OUTPUT_SUMMARY_LIMIT:
            errors.append(
                f"V12: span {sid} daybreak.output.summary length "
                f"{len(output_summary)} > {_OUTPUT_SUMMARY_LIMIT}")
        err_msg = attrs.get("daybreak.error.message")
        if isinstance(err_msg, str) and len(err_msg) > _ERROR_MESSAGE_LIMIT:
            errors.append(
                f"V12: span {sid} daybreak.error.message length "
                f"{len(err_msg)} > {_ERROR_MESSAGE_LIMIT}")

        # 时间戳 ISO 与纳秒一致性（允许 2ms 误差）
        ts_start = attrs.get("daybreak.timestamp.start")
        ts_end = attrs.get("daybreak.timestamp.end")
        parsed_start = _parse_iso_ns(ts_start)
        parsed_end = _parse_iso_ns(ts_end)
        if ts_start not in (None, "") and parsed_start is None:
            errors.append(
                f"V12: span {sid} daybreak.timestamp.start is not valid ISO8601")
        if ts_end not in (None, "") and parsed_end is None:
            errors.append(
                f"V12: span {sid} daybreak.timestamp.end is not valid ISO8601")
        if parsed_start is not None and parsed_end is not None \
                and parsed_start > parsed_end:
            errors.append(
                f"V12: span {sid} timestamp.start > timestamp.end")
        start_ns = _start_ns(rec)
        end_ns = _end_ns(rec)
        if parsed_start is not None and start_ns is not None \
                and abs(parsed_start - start_ns) > _TIMESTAMP_TOLERANCE_NS:
            errors.append(
                f"V12: span {sid} timestamp.start inconsistent with start_time")
        if parsed_end is not None and end_ns is not None \
                and abs(parsed_end - end_ns) > _TIMESTAMP_TOLERANCE_NS:
            errors.append(
                f"V12: span {sid} timestamp.end inconsistent with end_time")

    # ---- V13 状态 / 异常事件 ----
    for rec in recs:
        sid = _span_id(rec)
        attrs = _attrs(rec)
        status = str(attrs.get("daybreak.status") or "")
        code = _status_code(rec)
        if code == "UNSET":
            errors.append(f"V13: span {sid} status.code must not be UNSET")
        if status == "ok" and code != "OK":
            errors.append(
                f"V13: span {sid} daybreak.status=ok but status.code={code}")
        elif status == "error" and code != "ERROR":
            errors.append(
                f"V13: span {sid} daybreak.status=error but status.code={code}")
        elif status not in ("ok", "error"):
            errors.append(
                f"V13: span {sid} invalid daybreak.status {status!r}")

        events = rec.get("events") if isinstance(rec.get("events"), list) else []
        exc_events = [ev for ev in events
                      if isinstance(ev, dict) and ev.get("name") == "exception"]
        if status == "ok":
            if exc_events:
                errors.append(
                    f"V13: ok span {sid} must not contain exception events "
                    f"(found {len(exc_events)})")
        elif status == "error":
            err_type = attrs.get("error.type")
            err_code = attrs.get("daybreak.error.code")
            err_msg = attrs.get("daybreak.error.message")
            if not isinstance(err_type, str) or not err_type.strip():
                errors.append(f"V13: error span {sid} missing error.type")
            if not isinstance(err_code, str) or not err_code.strip():
                errors.append(f"V13: error span {sid} missing daybreak.error.code")
            if not isinstance(err_msg, str) or not err_msg.strip():
                errors.append(f"V13: error span {sid} missing daybreak.error.message")
            if isinstance(err_type, str) and isinstance(err_code, str) \
                    and err_type and err_code and err_type != err_code:
                errors.append(
                    f"V13: error span {sid} error.type '{err_type}' != "
                    f"daybreak.error.code '{err_code}'")
            if len(exc_events) == 0:
                errors.append(
                    f"V13: error span {sid} must have exactly 1 exception event (found 0)")
            elif len(exc_events) > 1:
                errors.append(
                    f"V13: error span {sid} duplicate exception events "
                    f"(found {len(exc_events)})")
            for ev in exc_events[:1]:
                ev_attrs = ev.get("attributes")
                ev_attrs = ev_attrs if isinstance(ev_attrs, dict) else {}
                for key in ("exception.type", "exception.message",
                            "exception.stacktrace", "daybreak.error.code",
                            "daybreak.error.message"):
                    if key not in ev_attrs:
                        errors.append(
                            f"V13: exception event on span {sid} missing {key}")
                for key in ("exception.type", "exception.message",
                            "exception.stacktrace", "daybreak.error.code",
                            "daybreak.error.message"):
                    if key in ev_attrs and not isinstance(ev_attrs.get(key), str):
                        errors.append(
                            f"V13: exception event on span {sid} {key} must be str")
                if isinstance(ev_attrs.get("exception.type"), str) \
                        and not ev_attrs["exception.type"].strip():
                    errors.append(
                        f"V13: exception event on span {sid} exception.type empty")
                if isinstance(ev_attrs.get("exception.message"), str) \
                        and not ev_attrs["exception.message"].strip():
                    errors.append(
                        f"V13: exception event on span {sid} exception.message empty")
                if isinstance(err_code, str) and ev_attrs.get("daybreak.error.code") \
                        not in (None, err_code):
                    errors.append(
                        f"V13: exception event on span {sid} error.code mismatch "
                        f"({ev_attrs.get('daybreak.error.code')!r} != {err_code!r})")

    # ---- V14 脱敏扫描（attributes 与事件属性） ----
    def _scan_attrs(span_id: str, attrs: dict, where: str) -> None:
        for key, value in attrs.items():
            key_str = str(key)
            if _SECRET_KEY_RE.search(key_str) and isinstance(value, str) \
                    and value.strip() not in ("", "***"):
                errors.append(
                    f"V14: plaintext secret in {where} attribute '{key_str}' "
                    f"on span {span_id}")
                continue
            values = value if isinstance(value, (list, tuple)) else [value]
            for item in values:
                if not isinstance(item, str) or not item:
                    continue
                if _BEARER_LEAK_RE.search(item):
                    errors.append(
                        f"V14: unmasked Bearer token in {where} '{key_str}' "
                        f"on span {span_id}")
                elif _SK_LEAK_RE.search(item):
                    errors.append(
                        f"V14: unmasked sk- key in {where} '{key_str}' "
                        f"on span {span_id}")
                elif _DATA_IMAGE_LEAK_RE.search(item):
                    errors.append(
                        f"V14: base64 image data leaked in {where} '{key_str}' "
                        f"on span {span_id}")
                elif _LONG_BASE64_LEAK_RE.search(item):
                    errors.append(
                        f"V14: long base64 blob leaked in {where} '{key_str}' "
                        f"on span {span_id}")
                elif _URL_USERINFO_LEAK_RE.search(item):
                    errors.append(
                        f"V14: URL credentials leaked in {where} '{key_str}' "
                        f"on span {span_id}")
                else:
                    for match in _EMBEDDED_SECRET_RE.finditer(item):
                        secret_val = match.group(1)
                        if secret_val not in ("", "***"):
                            errors.append(
                                f"V14: unmasked secret field in {where} "
                                f"'{key_str}' on span {span_id}")
                            break

    for rec in recs:
        sid = _span_id(rec)
        _scan_attrs(sid, _attrs(rec), "span")
        events = rec.get("events") if isinstance(rec.get("events"), list) else []
        for ev in events:
            if isinstance(ev, dict) and isinstance(ev.get("attributes"), dict):
                _scan_attrs(sid, ev["attributes"], "event")

    return ValidationResult(errors=errors, warnings=warnings)


# ============================ 辅助：构建 span 树 ============================

def build_span_tree(records: Sequence[dict]) -> dict[str, list[dict]]:
    """按 trace_id 构建 span 树（不修改输入记录）。

    返回 {trace_id: [root_node, ...]}，节点结构：
    {"span_id": ..., "name": ..., "record": <原记录引用>, "children": [节点...]}。
    父缺失或成环的 span 也会作为根挂出，保证所有记录可见。
    """
    recs = [r for r in (records or []) if isinstance(r, dict)]
    by_trace: dict[str, list[dict]] = {}
    for rec in recs:
        by_trace.setdefault(_trace_id(rec), []).append(rec)

    result: dict[str, list[dict]] = {}
    for tid, group in by_trace.items():
        ids = {_span_id(r) for r in group if _span_id(r)}
        children_map: dict[str, list[dict]] = {}
        roots_candidates: list[dict] = []
        for rec in group:
            pid = _parent_id(rec)
            if pid and pid in ids:
                children_map.setdefault(pid, []).append(rec)
            else:
                roots_candidates.append(rec)

        visited: set[str] = set()

        def _build(rec: dict) -> dict:
            sid = _span_id(rec)
            node: dict[str, Any] = {
                "span_id": sid,
                "name": str(rec.get("name") or ""),
                "record": rec,
                "children": [],
            }
            if sid:
                visited.add(sid)
            for child in children_map.get(sid, []):
                cid = _span_id(child)
                if cid and cid in visited:
                    continue
                node["children"].append(_build(child))
            return node

        roots = [_build(rec) for rec in roots_candidates]
        # 处理环中不可达节点：作为额外根挂出，保证不丢记录
        for rec in group:
            sid = _span_id(rec)
            if sid and sid not in visited:
                roots.append(_build(rec))
        result[tid] = roots
    return result


__all__ = ["ValidationResult", "validate_trace_records", "build_span_tree"]
