"""画布 Agent：草稿工具、建议单、应用/撤销与并发冲突。"""
from __future__ import annotations

import copy
import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from bridge import global_variable_service as gvs  # noqa: E402
from bridge import browser_automation as ba  # noqa: E402
from bridge import knowledge_service  # noqa: E402
from bridge import menu_service  # noqa: E402
from bridge import native_browser  # noqa: E402
from bridge import skill_service  # noqa: E402
from bridge import upload_service  # noqa: E402
from bridge import workflow_agent_service as agent  # noqa: E402
from bridge import workflow_service as ws  # noqa: E402

_REPO_ROOT = Path(__file__).resolve().parent.parent


@pytest.fixture
def iso_root(tmp_path):
    ws.set_root(tmp_path)
    menu_service.set_root(tmp_path)
    gvs.set_root(tmp_path)
    yield tmp_path
    ws.set_root(_REPO_ROOT)
    menu_service.set_root(_REPO_ROOT)
    gvs.set_root(_REPO_ROOT)


def _session(wf: dict) -> dict:
    return {
        "workflow_id": wf["id"],
        "workflow_name": wf["name"],
        "base": copy.deepcopy(wf),
        "draft": copy.deepcopy(wf),
        "base_revision": wf["revision"],
        "messages": [],
        "proposal": None,
        "updated_at": 0,
    }


def _draft_with_end(wf: dict) -> tuple[dict, str, str, str]:
    session = _session(wf)
    draft = session["draft"]
    start_id = next(n["id"] for n in draft["nodes"] if n["type"] == "start")
    delay = agent._op_add_node(draft, {"type": "delay", "data": {"seconds": 2}})
    end = agent._op_add_node(draft, {"type": "end"})
    agent._op_connect(draft, {"source": start_id, "target": delay["node_id"]})
    agent._op_connect(draft, {"source": delay["node_id"], "target": end["node_id"]})
    return session, start_id, delay["node_id"], end["node_id"]


def test_draft_tools_and_diff(iso_root):
    wf = ws.create_workflow("画布工具")
    session = _session(wf)
    draft = session["draft"]
    start_id = next(n["id"] for n in draft["nodes"] if n["type"] == "start")

    added = agent._op_add_node(draft, {"type": "http", "data": {"url": "https://example.com"}})
    node_id = added["node_id"]
    assert agent._find_node(draft, node_id)["data"]["url"] == "https://example.com"

    agent._op_update_node(draft, {"node_id": node_id, "data": {"method": "POST"}})
    assert agent._find_node(draft, node_id)["data"]["method"] == "POST"

    agent._op_connect(draft, {"source": start_id, "target": node_id})
    assert len(draft["edges"]) == 1
    # 重复连接不会产生重复边
    agent._op_connect(draft, {"source": start_id, "target": node_id})
    assert len(draft["edges"]) == 1

    diff = agent._diff(session["base"], draft)
    assert diff["stats"]["added_nodes"] == 1
    assert diff["stats"]["updated_nodes"] == 0
    assert diff["stats"]["added_edges"] == 1
    assert any("新增节点" in item for item in diff["changes"])

    agent._op_disconnect(draft, {"source": start_id, "target": node_id})
    assert draft["edges"] == []
    agent._op_delete_node(draft, {"node_id": node_id})
    assert agent._find_node(draft, node_id) is None


def test_auto_layout_and_variables(iso_root):
    wf = ws.create_workflow("布局")
    session = _session(wf)
    draft = session["draft"]
    end = agent._op_add_node(draft, {"type": "end"})
    agent._op_auto_layout(draft, {})
    start = next(n for n in draft["nodes"] if n["type"] == "start")
    end_node = agent._find_node(draft, end["node_id"])
    assert float(end_node["x"]) >= 80
    assert float(start["x"]) >= 80

    agent._op_set_variables(draft, {"variables": [
        {"name": "city", "type": "string", "value": "上海", "description": "城市"},
    ]})
    assert draft["variables"][0]["name"] == "city"
    with pytest.raises(agent.WorkflowChatError):
        agent._op_set_variables(draft, {"variables": [{"name": "bad-name", "type": "string"}]})


def test_add_note_node_and_layout_preserves_note(iso_root):
    """add_node(type="note") 成功；auto_layout 不改变 note 的 x/y。"""
    wf = ws.create_workflow("便利贴布局")
    session = _session(wf)
    draft = session["draft"]
    start_id = next(n["id"] for n in draft["nodes"] if n["type"] == "start")

    # 添加 note
    note = agent._op_add_node(draft, {"type": "note"})
    note_node = agent._find_node(draft, note["node_id"])
    assert note_node is not None
    assert note_node["type"] == "note"
    assert "content" in note_node["data"]
    assert note_node["data"]["color"] == "purple"
    orig_x, orig_y = note_node["x"], note_node["y"]

    # 添加 end + delay，连线后做 auto_layout
    end = agent._op_add_node(draft, {"type": "end"})
    delay = agent._op_add_node(draft, {"type": "delay", "data": {"seconds": 1}})
    agent._op_connect(draft, {"source": start_id, "target": delay["node_id"]})
    agent._op_connect(draft, {"source": delay["node_id"], "target": end["node_id"]})
    agent._op_auto_layout(draft, {})

    # note 的 x/y 保持不变
    note_after = agent._find_node(draft, note["node_id"])
    assert note_after["x"] == orig_x, "auto_layout 不应改变 note 的 x"
    assert note_after["y"] == orig_y, "auto_layout 不应改变 note 的 y"
    # 非 note 节点被重排
    start_node = next(n for n in draft["nodes"] if n["type"] == "start")
    assert float(start_node["x"]) >= 80, "start 节点应被布局"


def test_finish_proposal_apply_and_undo(iso_root):
    wf = ws.create_workflow("应用建议")
    session, _start, delay_id, _end = _draft_with_end(wf)
    agent._SESSIONS[agent._session_key(wf["id"], "s1")] = session

    result = agent._finish_proposal(session, {"summary": "加入延时节点"})
    assert result["ok"] is True
    proposal_id = result["proposal_id"]
    assert session["proposal"]["diff"]["stats"]["added_nodes"] == 2

    applied = agent.apply_proposal(wf["id"], "s1", proposal_id, wf["revision"])
    assert applied["revision"] == wf["revision"] + 1
    saved = ws.get_workflow(wf["id"])
    assert saved["revision"] == applied["revision"]
    assert any(n["id"] == delay_id for n in saved["nodes"])
    assert applied["snapshot_id"]

    undone = agent.undo_last(wf["id"], expected_revision=saved["revision"])
    assert undone["revision"] == saved["revision"] + 1
    restored = ws.get_workflow(wf["id"])
    assert all(n["id"] != delay_id for n in restored["nodes"])
    # 撤销不会删除原有开始节点
    assert any(n["type"] == "start" for n in restored["nodes"])


def test_apply_rejects_stale_revision(iso_root):
    wf = ws.create_workflow("并发建议")
    session, _start, _delay, _end = _draft_with_end(wf)
    agent._SESSIONS[agent._session_key(wf["id"], "s2")] = session
    result = agent._finish_proposal(session, {"summary": "修改"})
    assert result["ok"] is True

    # 用户在 Agent 生成建议后又保存了画布
    ws.save_workflow(wf, expected_revision=wf["revision"])

    with pytest.raises(agent.WorkflowChatError) as e:
        agent.apply_proposal(wf["id"], "s2", result["proposal_id"], wf["revision"])
    assert e.value.code == "WORKFLOW_CONFLICT"


def test_snapshot_is_not_listed_as_workflow(iso_root):
    wf = ws.create_workflow("快照隔离")
    sid = ws.snapshot_workflow(wf["id"], "agent")
    assert sid
    ids = [item["id"] for item in ws.list_workflows()]
    assert wf["id"] in ids
    assert all(not item_id.startswith(".") for item_id in ids)
    # 快照目录不在工作流列表里
    assert len([p for p in (iso_root / "data" / "workflows").glob("*.json")]) == 1


# ---------------------------------------------------------------- 会话选项 / 附件
def _mock_llm(monkeypatch, captured: list) -> None:
    """替换模型配置与 chat_completion，避免真实网络请求。"""
    monkeypatch.setattr(
        agent.llm_service, "get_config",
        lambda: {"model": "fake-model", "base_url": "https://fake.example/v1",
                 "api_key": "fake-key"})

    def fake_chat(messages, **kwargs):
        captured.append({"messages": messages, **kwargs})
        return {
            "content": "好的",
            "tool_calls": [],
            "message": {"role": "assistant", "content": "好的"},
            "model": "fake-model",
            "usage": {},
            "finish_reason": "stop",
        }

    monkeypatch.setattr(agent.llm_service, "chat_completion", fake_chat)

    def fake_stream(messages, *, on_delta=None, on_reasoning=None, **kwargs):
        result = fake_chat(messages, **kwargs)
        if on_delta and result.get("content"):
            on_delta(result["content"])
        return result

    monkeypatch.setattr(agent.llm_service, "chat_completion_stream", fake_stream)


def _tool_names(tools: list) -> list:
    return [str(((t.get("function") or {}).get("name")) or "") for t in tools]


def test_chat_default_behavior_unchanged(iso_root, monkeypatch):
    wf = ws.create_workflow("默认选项")
    captured: list = []
    _mock_llm(monkeypatch, captured)

    result = agent.agent_chat(wf["id"], "你好")
    assert result["reply"] == "好的"
    call = captured[0]
    assert call["reasoning_effort"] == ""
    assert _tool_names(call["tools"]) == _tool_names(agent.TOOLS)
    # 未传 mode 时按手动审批处理，工具清单必须包含 finish_proposal
    assert "finish_proposal" in _tool_names(call["tools"])
    assert result["auto_applied"] is False
    assert result["draft_reset"] is False
    # 无附件时当前轮仍是纯文本
    assert call["messages"][-1] == {"role": "user", "content": "你好"}


def test_chat_passes_reasoning_effort(iso_root, monkeypatch):
    wf = ws.create_workflow("思考等级")
    captured: list = []
    _mock_llm(monkeypatch, captured)

    agent.agent_chat(wf["id"], "hi", options={"reasoning_effort": "high"})
    assert captured[0]["reasoning_effort"] == "high"


def test_chat_rejects_invalid_reasoning_effort(iso_root):
    with pytest.raises(agent.WorkflowChatError) as e:
        agent.agent_chat("wf", "hi", options={"reasoning_effort": "ultra"})
    assert e.value.code == "CHAT_OPTION_INVALID"


def test_chat_with_skill(iso_root, monkeypatch):
    wf = ws.create_workflow("技能会话")
    captured: list = []
    _mock_llm(monkeypatch, captured)
    monkeypatch.setattr(
        agent.skill_service, "get_skill",
        lambda sid: {"id": sid, "name": "审核技能", "description": "审查规范",
                     "content": "完整技能正文", "files": ["ref.md"]})

    result = agent.agent_chat(wf["id"], "按规范检查", options={"skills": ["review"]})
    call = captured[0]
    assert "审核技能" in call["messages"][0]["content"]
    assert "skill_load" in _tool_names(call["tools"])

    session = agent._SESSIONS[agent._session_key(wf["id"], result["session_id"])]
    loaded = agent._execute_tool("skill_load", {"id": "review"}, session)
    assert loaded["content"] == "完整技能正文"
    assert loaded["files"] == ["ref.md"]


def test_chat_with_knowledge_base(iso_root, monkeypatch):
    wf = ws.create_workflow("知识库会话")
    captured: list = []
    searched: dict = {}
    _mock_llm(monkeypatch, captured)
    monkeypatch.setattr(
        agent.knowledge_service, "list_bases",
        lambda: [{"id": "kb1", "name": "产品库"}, {"id": "kb2", "name": "其他库"}])
    monkeypatch.setattr(
        agent.knowledge_service, "base_paths",
        lambda ids: [f"/kb/{item}" for item in ids])
    monkeypatch.setattr(agent.knowledge_service, "tool_schema", knowledge_service.tool_schema)

    def fake_search(paths, query, top_k=5):
        searched["paths"] = list(paths)
        searched["query"] = query
        return {"query": query, "results": [], "scanned_files": 0, "truncated": False}

    monkeypatch.setattr(agent.knowledge_service, "search", fake_search)

    result = agent.agent_chat(
        wf["id"], "查资料", options={"knowledge_bases": ["kb1"]})
    call = captured[0]
    assert "产品库" in call["messages"][0]["content"]
    assert "knowledge_search" in _tool_names(call["tools"])

    session = agent._SESSIONS[agent._session_key(wf["id"], result["session_id"])]
    assert session["knowledge_paths"] == ["/kb/kb1"]
    agent._execute_tool("knowledge_search", {"query": "价格"}, session)
    # 只检索选中的知识库
    assert searched["paths"] == ["/kb/kb1"]


def test_chat_attachment_in_current_turn_only(iso_root, monkeypatch):
    wf = ws.create_workflow("附件会话")
    captured: list = []
    _mock_llm(monkeypatch, captured)
    root = upload_service.uploads_dir()
    root.mkdir(parents=True, exist_ok=True)
    path = root / "a.txt"
    path.write_text("附件内容", encoding="utf-8")

    result = agent.agent_chat(
        wf["id"], "看看这个",
        attachments=[{"name": "a.txt", "type": "text", "value": str(path)}])
    content = captured[0]["messages"][-1]["content"]
    assert isinstance(content, list)
    texts = [part.get("text", "") for part in content if part.get("type") == "text"]
    assert texts[0] == "看看这个"
    assert any("附件内容" in item for item in texts)

    session = agent._SESSIONS[agent._session_key(wf["id"], result["session_id"])]
    history = session["messages"][-2]["content"]
    assert "[附件：a.txt]" in history
    assert "附件内容" not in history


def test_chat_rejects_invalid_attachment(iso_root, monkeypatch):
    wf = ws.create_workflow("非法附件")
    captured: list = []
    _mock_llm(monkeypatch, captured)
    outside = iso_root / "outside.txt"
    outside.write_text("x", encoding="utf-8")

    with pytest.raises(agent.WorkflowChatError) as e:
        agent.agent_chat(
            wf["id"], "hi",
            attachments=[{"name": "outside.txt", "type": "text", "value": str(outside)}])
    assert e.value.code == "CHAT_ATTACHMENT_INVALID"
    assert captured == []


def test_chat_rejects_too_many_attachments(iso_root, monkeypatch):
    wf = ws.create_workflow("附件过多")
    root = upload_service.uploads_dir()
    root.mkdir(parents=True, exist_ok=True)
    path = root / "a.txt"
    path.write_text("x", encoding="utf-8")
    many = [{"name": "a.txt", "type": "text", "value": str(path)}] * 5

    with pytest.raises(agent.WorkflowChatError) as e:
        agent.agent_chat(wf["id"], "hi", attachments=many)
    assert e.value.code == "CHAT_ATTACHMENT_INVALID"


def test_chat_rejects_missing_skill(iso_root):
    wf = ws.create_workflow("缺失技能")
    with pytest.raises(agent.WorkflowChatError) as e:
        agent.agent_chat(wf["id"], "hi", options={"skills": ["missing-skill"]})
    assert e.value.code == "CHAT_OPTION_INVALID"
    assert "missing-skill" in str(e.value)


def test_chat_rejects_missing_knowledge_base(iso_root, monkeypatch):
    wf = ws.create_workflow("缺失知识库")
    monkeypatch.setattr(agent.knowledge_service, "list_bases", lambda: [])
    with pytest.raises(agent.WorkflowChatError) as e:
        agent.agent_chat(wf["id"], "hi", options={"knowledge_bases": ["kb_missing"]})
    assert e.value.code == "CHAT_OPTION_INVALID"
    assert "kb_missing" in str(e.value)


def test_message_length_limit_scales_with_model_context(iso_root, monkeypatch):
    """单条消息上限按激活模型 max_input_tokens 动态推导（未配置回退 8000）。"""
    wf = ws.create_workflow("消息长度")
    _mock_llm(monkeypatch, [])

    # max_input_tokens=456704 → 上限 228352：2 万字符通过、超限拒绝
    monkeypatch.setattr(agent.llm_service, "get_config", lambda: {
        "model": "m", "base_url": "https://fake.example/v1", "api_key": "sk",
        "max_input_tokens": 456704})
    assert agent.llm_service.message_char_limit(456704) == 228352
    assert agent.agent_chat(wf["id"], "x" * 20000)["reply"] == "好的"
    with pytest.raises(agent.WorkflowChatError) as e:
        agent.agent_chat(wf["id"], "x" * 300000)
    assert e.value.code == "CHAT_MESSAGE_TOO_LONG"
    assert "300000" not in str(e.value) and "228352" in str(e.value)

    # 未配置 max_input_tokens（0/缺失）→ 回退 8000：8001 字符拒绝
    monkeypatch.setattr(agent.llm_service, "get_config", lambda: {
        "model": "m", "base_url": "https://fake.example/v1", "api_key": "sk"})
    with pytest.raises(agent.WorkflowChatError) as e:
        agent.agent_chat(wf["id"], "x" * 8001)
    assert e.value.code == "CHAT_MESSAGE_TOO_LONG"
    assert "8000" in str(e.value)


# ---------------------------------------------------------------- 三档模式
def _tool_call(name: str, args: dict, call_id: str) -> dict:
    return {
        "id": call_id,
        "type": "function",
        "function": {"name": name, "arguments": json.dumps(args, ensure_ascii=False)},
    }


def _mock_scripted_llm(monkeypatch, captured: list, script: list) -> None:
    """按脚本依次返回模型响应：工具调用用脚本项，最后一项为纯文本收尾。"""
    monkeypatch.setattr(
        agent.llm_service, "get_config",
        lambda: {"model": "fake-model", "base_url": "https://fake.example/v1",
                 "api_key": "fake-key"})
    state = {"index": 0}

    def fake_chat(messages, **kwargs):
        captured.append({"messages": messages, **kwargs})
        index = min(state["index"], len(script) - 1)
        state["index"] += 1
        item = script[index]
        content = str(item.get("content") or "")
        calls = copy.deepcopy(item.get("tool_calls") or [])
        return {
            "content": content,
            "tool_calls": calls,
            "message": {"role": "assistant", "content": content, "tool_calls": calls},
            "model": "fake-model",
            "usage": {},
            "finish_reason": "tool_calls" if calls else "stop",
        }

    monkeypatch.setattr(agent.llm_service, "chat_completion", fake_chat)

    def fake_stream(messages, *, on_delta=None, on_reasoning=None, **kwargs):
        result = fake_chat(messages, **kwargs)
        if on_delta and result.get("content"):
            on_delta(result["content"])
        return result

    monkeypatch.setattr(agent.llm_service, "chat_completion_stream", fake_stream)


def test_chat_streams_events_via_sink(iso_root, monkeypatch):
    wf = ws.create_workflow("流式输出")
    captured: list = []
    _mock_llm(monkeypatch, captured)
    events: list = []
    result = agent.agent_chat(
        wf["id"], "你好", event_sink=lambda e, p: events.append((e, p)),
    )
    assert result["reply"] == "好的"
    assert any(e == "step" and p.get("event") == "round_start" for e, p in events)
    assert any(e == "delta" and p.get("text") == "好的" for e, p in events)


def test_chat_read_mode_is_read_only(iso_root, monkeypatch):
    wf = ws.create_workflow("只读会话")
    captured: list = []
    _mock_scripted_llm(monkeypatch, captured, [
        {"tool_calls": [_tool_call("add_node", {"type": "delay"}, "c1")]},
        {"content": "当前为只读模式，只能给出修改思路"},
    ])
    before = ws.get_workflow(wf["id"])

    result = agent.agent_chat(wf["id"], "加个延时", options={"mode": "read"})

    names = _tool_names(captured[0]["tools"])
    for expected in ("get_workflow", "get_node_schema", "validate_draft"):
        assert expected in names
    for forbidden in ("add_node", "update_node", "delete_node", "connect_nodes",
                      "disconnect_nodes", "set_variables", "auto_layout",
                      "finish_proposal"):
        assert forbidden not in names
    # 模型强行调用写工具时，服务端兜底返回只读错误，草稿保持不变
    tool_message = captured[1]["messages"][-1]
    assert tool_message["role"] == "tool"
    assert "TOOL_READ_ONLY" in tool_message["content"]
    assert result["proposal"] is None
    assert result["auto_applied"] is False
    after = ws.get_workflow(wf["id"])
    assert after["revision"] == before["revision"]
    assert len(after["nodes"]) == len(before["nodes"])


def test_chat_auto_mode_applies_and_snapshots(iso_root, monkeypatch):
    wf = ws.create_workflow("自动执行")
    captured: list = []
    _mock_scripted_llm(monkeypatch, captured, [
        {"tool_calls": [_tool_call("add_node", {"type": "delay", "data": {"seconds": 3}}, "c1")]},
        {"tool_calls": [_tool_call("finish_proposal", {"summary": "加入延时节点"}, "c2")]},
        {"content": "已经加好了"},
    ])
    before = ws.get_workflow(wf["id"])

    result = agent.agent_chat(wf["id"], "加个延时", options={"mode": "auto"})

    saved = ws.get_workflow(wf["id"])
    assert saved["revision"] == before["revision"] + 1
    assert len(saved["nodes"]) == len(before["nodes"]) + 1
    assert any(n["type"] == "delay" for n in saved["nodes"])
    assert result["auto_applied"] is True
    assert result["revision"] == saved["revision"]
    assert result["workflow"]["revision"] == saved["revision"]
    assert result["proposal"]["applied"] is True
    assert result["proposal"]["auto_applied"] is True
    # 自动应用前已写入快照
    assert len(list(ws._snapshots_dir(wf["id"]).glob("*.json"))) == 1
    assert "已自动应用本次修改" in result["reply"]


def test_chat_auto_mode_keeps_manual_card_on_validation_error(iso_root, monkeypatch):
    wf = ws.create_workflow("自动校验失败")
    captured: list = []
    _mock_scripted_llm(monkeypatch, captured, [
        {"tool_calls": [_tool_call(
            "set_variables",
            {"variables": [{"name": "cfg", "type": "object", "value": "not-json"}]},
            "c1")]},
        {"tool_calls": [_tool_call("finish_proposal", {"summary": "增加变量"}, "c2")]},
        {"content": "校验未通过，请确认"},
    ])
    before = ws.get_workflow(wf["id"])

    result = agent.agent_chat(wf["id"], "加个对象变量", options={"mode": "auto"})

    saved = ws.get_workflow(wf["id"])
    assert saved["revision"] == before["revision"]
    assert saved["variables"] == before["variables"]
    assert result["auto_applied"] is False
    assert "workflow" not in result
    assert result["proposal"]["applied"] is False
    assert result["proposal"]["can_apply"] is False
    assert result["proposal"]["errors"]


def test_chat_auto_mode_reports_apply_conflict(iso_root, monkeypatch):
    wf = ws.create_workflow("自动应用冲突")
    captured: list = []
    _mock_scripted_llm(monkeypatch, captured, [
        {"tool_calls": [_tool_call("add_node", {"type": "delay"}, "c1")]},
        {"tool_calls": [_tool_call("finish_proposal", {"summary": "加入延时"}, "c2")]},
        {"content": "应用失败"},
    ])
    before = ws.get_workflow(wf["id"])

    def fail_apply(*_args, **_kwargs):
        raise agent.WorkflowChatError("WORKFLOW_CONFLICT", "画布已变化")

    monkeypatch.setattr(agent, "apply_proposal", fail_apply)

    result = agent.agent_chat(wf["id"], "加个延时", options={"mode": "auto"})

    saved = ws.get_workflow(wf["id"])
    assert saved["revision"] == before["revision"]
    assert len(saved["nodes"]) == len(before["nodes"])
    assert result["auto_applied"] is False
    assert result["proposal"]["applied"] is False
    assert result["proposal"]["stale"] is True
    assert result["proposal"]["can_apply"] is False
    assert result["proposal"]["auto_apply_error"] == "画布已变化"


def test_chat_mode_switch_resets_draft(iso_root, monkeypatch):
    wf = ws.create_workflow("模式切换")
    captured: list = []
    _mock_scripted_llm(monkeypatch, captured, [
        # 第一轮：手动模式下只改草稿，不 finish，也不应用
        {"tool_calls": [_tool_call("add_node", {"type": "delay"}, "c1")]},
        {"content": "已加入草稿"},
        # 第二轮：切换自动模式后只回复
        {"content": "OK"},
    ])
    before = ws.get_workflow(wf["id"])

    first = agent.agent_chat(
        wf["id"], "加个延时", session_id="s-mode", options={"mode": "manual"})
    assert first["draft_reset"] is False
    assert first["proposal"] is not None
    session = agent._SESSIONS[agent._session_key(wf["id"], "s-mode")]
    assert len(session["draft"]["nodes"]) == len(before["nodes"]) + 1

    second = agent.agent_chat(
        wf["id"], "只回复 OK", session_id="s-mode", options={"mode": "auto"})

    # 切换模式后旧草稿被丢弃，不会把上一轮的修改写盘
    assert second["draft_reset"] is True
    assert second["auto_applied"] is False
    assert second["proposal"] is None
    assert len(session["draft"]["nodes"]) == len(before["nodes"])
    saved = ws.get_workflow(wf["id"])
    assert saved["revision"] == before["revision"]
    assert len(saved["nodes"]) == len(before["nodes"])


def test_cancel_unknown_request():
    with pytest.raises(agent.WorkflowChatError) as e:
        agent.cancel("no-such-request")
    assert e.value.code == "CHAT_CANCEL_NOT_FOUND"
    with pytest.raises(agent.WorkflowChatError):
        agent.cancel("")


def test_cancel_sets_inflight_event():
    import threading
    ev = threading.Event()
    with agent._inflight_lock:
        agent._inflight["c1"] = {"cancel_event": ev, "workflow_id": "w1"}
    try:
        out = agent.cancel("c1", "w1")
        assert out == {"ok": True, "request_id": "c1"}
        assert ev.is_set()
    finally:
        with agent._inflight_lock:
            agent._inflight.pop("c1", None)


def test_chat_cancel_persists_partial(iso_root, monkeypatch):
    wf = ws.create_workflow("cancel")
    monkeypatch.setattr(agent.llm_service, "get_config",
                        lambda: {"model": "fake-model", "base_url": "https://fake.example/v1",
                                 "api_key": "fake-key"})

    def fake_stream(messages, *, on_delta=None, on_reasoning=None, **kwargs):
        ev = kwargs.get("cancel_event")
        assert ev is not None
        if on_delta:
            on_delta("partial")
        ev.set()
        raise agent.llm_service.LLMError("LLM_CANCELLED", "model call has been cancelled")

    monkeypatch.setattr(agent.llm_service, "chat_completion_stream", fake_stream)
    events: list = []
    result = agent.agent_chat(
        wf["id"], "hello",
        event_sink=lambda k, f: events.append(k),
        request_id="req-cancel",
    )
    assert result["cancelled"] is True
    assert "partial" in result["reply"]
    assert result["reply"].endswith("\u5df2\u505c\u6b62\uff09")
    assert "cancelled" in events
    with agent._inflight_lock:
        assert "req-cancel" not in agent._inflight


# ---------------------------------------------------------------- 画布浏览器页面只读工具 get_canvas_page


def _canvas_session(iso_root, monkeypatch, has_session: bool = True) -> dict:
    """构造含 workflow_id 的最小会话；默认 mock 画布浏览器会话存在。"""
    wf = ws.create_workflow("画布浏览器页面")
    session = _session(wf)
    monkeypatch.setattr(native_browser, "has_session", lambda tab: has_session)
    return session


def test_get_canvas_page_no_session(iso_root, monkeypatch):
    """会话不存在：结构化 CANVAS_PAGE_NO_SESSION，不抛异常。"""
    session = _canvas_session(iso_root, monkeypatch, has_session=False)
    out = agent._op_get_canvas_page(session["workflow_id"], {})
    assert out["ok"] is False
    assert out["error"] == "CANVAS_PAGE_NO_SESSION"
    assert "画布浏览器未打开" in out["message"]


def test_get_canvas_page_default_outline(iso_root, monkeypatch):
    """会话存在 + 默认 outline：mock eval_js 返回行列表。"""
    session = _canvas_session(iso_root, monkeypatch)
    monkeypatch.setattr(
        ba, "get_page_info",
        lambda tab: {"url": "https://example.com/p", "title": "示例页"})
    monkeypatch.setattr(
        ba, "eval_js",
        lambda tab, script, timeout=30: [
            '1 div #main "欢迎"',
            '  2 span .title "你好"',
        ])
    out = agent._op_get_canvas_page(session["workflow_id"], {})
    assert out["ok"] is True
    assert out["url"] == "https://example.com/p"
    assert out["title"] == "示例页"
    assert out["view"] == "outline"
    assert out["outline"] == ['1 div #main "欢迎"', '  2 span .title "你好"']
    assert "shadow DOM" in out["note"]
    assert "虚拟列表" in out["note"]


def test_get_canvas_page_text_truncates_to_4000_by_default(iso_root, monkeypatch):
    session = _canvas_session(iso_root, monkeypatch)
    monkeypatch.setattr(
        ba, "get_page_info", lambda tab: {"url": "u", "title": "t"})
    long = "a" * 5000
    monkeypatch.setattr(ba, "eval_js", lambda tab, script, timeout=30: long)
    out = agent._op_get_canvas_page(session["workflow_id"], {"view": "text"})
    assert out["ok"] is True
    assert out["text"] == "a" * 4000 + "…"
    assert out["truncated"] is True


def test_get_canvas_page_text_with_selector_uses_extract(iso_root, monkeypatch):
    session = _canvas_session(iso_root, monkeypatch)
    calls: dict = {}

    def fake_extract(tab, selector, mode="text", attr="", timeout=30, **_kw):
        calls.update({"tab": tab, "selector": selector, "mode": mode})
        return {"value": "选定文本"}

    monkeypatch.setattr(ba, "get_page_info", lambda tab: {"url": "u", "title": "t"})
    monkeypatch.setattr(ba, "extract", fake_extract)
    out = agent._op_get_canvas_page(
        session["workflow_id"], {"view": "text", "selector": "#hero"})
    assert out["ok"] is True
    assert out["text"] == "选定文本"
    assert out["truncated"] is False
    assert calls["selector"] == "#hero"
    assert calls["mode"] == "text"
    assert calls["tab"] == f"wf::{session['workflow_id']}"


def test_get_canvas_page_html_default_truncates_to_8000(iso_root, monkeypatch):
    session = _canvas_session(iso_root, monkeypatch)
    monkeypatch.setattr(
        ba, "get_page_info", lambda tab: {"url": "u", "title": "t"})
    long = "<" + "x" * 9000 + ">"
    monkeypatch.setattr(ba, "eval_js", lambda tab, script, timeout=30: long)
    out = agent._op_get_canvas_page(session["workflow_id"], {"view": "html"})
    assert out["ok"] is True
    assert out["html"] == long[:8000] + "…"
    assert out["truncated"] is True


def test_get_canvas_page_html_with_selector_uses_extract(iso_root, monkeypatch):
    session = _canvas_session(iso_root, monkeypatch)
    seen: dict = {}

    def fake_extract(tab, selector, mode="text", attr="", timeout=30, **_kw):
        seen.update({"selector": selector, "mode": mode})
        return {"value": "<i>片段</i>"}

    monkeypatch.setattr(ba, "get_page_info", lambda tab: {"url": "u", "title": "t"})
    monkeypatch.setattr(ba, "extract", fake_extract)
    out = agent._op_get_canvas_page(
        session["workflow_id"], {"view": "html", "selector": ".box"})
    assert out["ok"] is True
    assert out["html"] == "<i>片段</i>"
    assert seen == {"selector": ".box", "mode": "html"}


def test_get_canvas_page_elements_passes_query(iso_root, monkeypatch):
    session = _canvas_session(iso_root, monkeypatch)
    seen: dict = {}

    def fake_pick(tab, query="", limit=50, **_kw):
        seen.update({"tab": tab, "query": query, "limit": limit})
        return [{"i": 1, "tag": "button", "text": "登录", "cls": "btn",
                 "x": 10, "y": 20, "w": 40, "h": 22}]

    monkeypatch.setattr(ba, "get_page_info", lambda tab: {"url": "u", "title": "t"})
    monkeypatch.setattr(ba, "pick_elements", fake_pick)
    out = agent._op_get_canvas_page(
        session["workflow_id"], {"view": "elements", "query": "登录"})
    assert out["ok"] is True
    assert out["view"] == "elements"
    assert out["elements"][0]["text"] == "登录"
    assert "i 为编号" in out["note"]
    assert seen["query"] == "登录"
    assert seen["limit"] == 50
    assert seen["tab"] == f"wf::{session['workflow_id']}"


def test_get_canvas_page_max_chars_honored(iso_root, monkeypatch):
    session = _canvas_session(iso_root, monkeypatch)
    monkeypatch.setattr(
        ba, "get_page_info", lambda tab: {"url": "u", "title": "t"})
    long = "z" * 300
    monkeypatch.setattr(ba, "eval_js", lambda tab, script, timeout=30: long)
    out = agent._op_get_canvas_page(
        session["workflow_id"], {"view": "text", "max_chars": 100})
    assert out["text"] == "z" * 100 + "…"
    assert out["truncated"] is True
    out2 = agent._op_get_canvas_page(
        session["workflow_id"], {"view": "html", "max_chars": 50})
    assert out2["html"] == "z" * 50 + "…"


def test_get_canvas_page_get_page_info_error(iso_root, monkeypatch):
    """get_page_info 抛 BrowserAutomationError → 结构化错误，不向上抛。"""
    session = _canvas_session(iso_root, monkeypatch)

    def boom(tab):
        raise ba.BrowserAutomationError("BROWSER_UI_TIMEOUT", "UI 线程超时")

    monkeypatch.setattr(ba, "get_page_info", boom)
    out = agent._op_get_canvas_page(session["workflow_id"], {})
    assert out["ok"] is False
    assert out["error"] == "BROWSER_UI_TIMEOUT"
    assert out["message"] == "UI 线程超时"


def test_get_canvas_page_eval_js_error_returns_structured(iso_root, monkeypatch):
    """outline 视图 eval_js 抛错 → 结构化错误，不抛异常。"""
    session = _canvas_session(iso_root, monkeypatch)
    monkeypatch.setattr(ba, "get_page_info", lambda tab: {"url": "u", "title": "t"})

    def bad_eval(tab, script, timeout=30):
        raise ba.BrowserAutomationError("JS_ERROR", "脚本异常")

    monkeypatch.setattr(ba, "eval_js", bad_eval)
    out = agent._op_get_canvas_page(session["workflow_id"], {"view": "outline"})
    assert out["ok"] is False
    assert out["error"] == "JS_ERROR"
    assert out["message"] == "脚本异常"


def test_get_canvas_page_bad_view(iso_root, monkeypatch):
    session = _canvas_session(iso_root, monkeypatch)
    out = agent._op_get_canvas_page(session["workflow_id"], {"view": "bogus"})
    assert out["ok"] is False
    assert out["error"] == "BAD_VIEW"


def test_read_mode_build_tools_and_execute_allows_get_canvas_page(iso_root, monkeypatch):
    """mode=read：_build_tools 含 get_canvas_page，_execute_tool 对其放行。"""
    wf = ws.create_workflow("只读工具清单")
    session = _session(wf)
    session["options"] = {"mode": "read", "skills": [], "knowledge_bases": [],
                          "reasoning_effort": ""}
    tools = agent._build_tools(session["options"], None)
    names = _tool_names(tools)
    assert "get_canvas_page" in names
    # 写工具与 finish_proposal 仍不暴露
    for forbidden in ("add_node", "update_node", "finish_proposal"):
        assert forbidden not in names

    monkeypatch.setattr(native_browser, "has_session", lambda tab: False)
    # 不报 TOOL_READ_ONLY，而是正常的会话缺失结构化结果
    out = agent._execute_tool("get_canvas_page", {}, session)
    assert out["error"] == "CANVAS_PAGE_NO_SESSION"


def test_manual_and_auto_modes_include_get_canvas_page(iso_root, monkeypatch):
    wf = ws.create_workflow("工具清单各模式")
    session = _session(wf)
    for mode in ("manual", "auto"):
        opts = {"mode": mode, "skills": [], "knowledge_bases": [],
                "reasoning_effort": ""}
        names = _tool_names(agent._build_tools(opts, None))
        assert "get_canvas_page" in names, mode
        # 服务端兜底：只读拦截只发生在 read 模式
        monkeypatch.setattr(native_browser, "has_session", lambda tab: False)
        out = agent._execute_tool("get_canvas_page", {}, session)
        assert out["error"] == "CANVAS_PAGE_NO_SESSION", mode


def test_system_prompt_canvas_browser_open(iso_root, monkeypatch):
    """会话存在：system prompt 注入「画布浏览器当前页面」。"""
    wf = ws.create_workflow("系统提示打开态")
    monkeypatch.setattr(
        native_browser, "has_session",
        lambda tab: tab == f"wf::{wf['id']}")
    monkeypatch.setattr(
        ba, "get_page_info",
        lambda tab: {"url": "https://chat.example.com", "title": "Chat"})
    prompt = agent._system_prompt(
        wf, wf["name"], workflow_id=wf["id"])
    assert "画布浏览器当前页面：Chat https://chat.example.com" in prompt


def test_system_prompt_canvas_browser_closed(iso_root, monkeypatch):
    """会话不存在：system prompt 注入「画布浏览器未打开」。"""
    wf = ws.create_workflow("系统提示未打开")
    monkeypatch.setattr(native_browser, "has_session", lambda tab: False)
    prompt = agent._system_prompt(wf, wf["name"], workflow_id=wf["id"])
    assert "画布浏览器未打开" in prompt


def test_system_prompt_canvas_browser_read_failure_degrades(iso_root, monkeypatch):
    """get_page_info 异常时降级为未打开文案，不阻断 prompt 构建。"""
    wf = ws.create_workflow("系统提示读失败")
    monkeypatch.setattr(native_browser, "has_session", lambda tab: True)

    def boom(tab):
        raise ba.BrowserAutomationError("BROWSER_UI_TIMEOUT", "超时")

    monkeypatch.setattr(ba, "get_page_info", boom)
    prompt = agent._system_prompt(wf, wf["name"], workflow_id=wf["id"])
    assert "画布浏览器未打开" in prompt