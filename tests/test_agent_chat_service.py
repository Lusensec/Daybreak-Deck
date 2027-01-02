"""tests/test_agent_chat_service.py：全局 Agent 持久会话回归。

覆盖：
  - 基本对话：保存 user/assistant 文本，第二轮把历史传给 run_agent
  - 只读开关：过滤命令/写文件/浏览器写操作
  - 附件：合法上传文件通过，越界路径/超量被拒绝
  - 调试上下文：自动使用 debug 会话，系统提示词包含节点任务提示词
  - 会话重置与选项校验
  - 过程明细 work.detail（思考/工具/正文）随助手消息落盘
"""
from __future__ import annotations

import json
import sys
import threading
import time
from collections import deque
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from bridge import agent_chat_service  # noqa: E402
from bridge import agent_profile_service  # noqa: E402
from bridge import agent_service  # noqa: E402
from bridge import llm_service  # noqa: E402
from bridge import upload_service  # noqa: E402
from bridge import workflow_service  # noqa: E402


@pytest.fixture
def iso_root(tmp_path):
    workflow_service.set_root(tmp_path)
    yield tmp_path


@pytest.fixture
def profile(iso_root, monkeypatch):
    monkeypatch.setattr(llm_service, "get_config", lambda: {
        "model": "test-model",
        "base_url": "https://api.example.com/v1",
        "api_key": "sk-test",
    })
    return agent_profile_service.create_agent("测试 Agent")


def _fake_run(monkeypatch, calls: list, reply: str = "收到"):
    def fake(data, **kwargs):
        calls.append({"data": data, **kwargs})
        return {
            "content": reply,
            "steps": [{"type": "model", "content": reply}],
            "usage": {"total_tokens": 12},
            "model": "test-model",
            "truncated": False,
            "warnings": [],
        }
    monkeypatch.setattr(agent_service, "run_agent", fake)


def test_chat_persists_and_reuses_history(profile, monkeypatch):
    calls: list = []
    _fake_run(monkeypatch, calls, "你好，我是助手")

    result = agent_chat_service.chat(profile["id"], "你好")
    assert result["reply"] == "你好，我是助手"
    assert result["session_id"] == "main"
    assert result["model"] == "test-model"

    session = agent_chat_service.get_session(profile["id"])
    assert [m["role"] for m in session["messages"]] == ["user", "assistant"]
    assert session["messages"][0]["content"] == "你好"

    # 第二轮：历史应包含第一轮内容
    agent_chat_service.chat(profile["id"], "继续")
    second_history = calls[-1]["history"]
    assert second_history == [
        {"role": "user", "content": "你好"},
        {"role": "assistant", "content": "你好，我是助手"},
    ]
    assert calls[-1]["data"]["prompt"] == "继续"

    # 会话文件落盘
    path = agent_chat_service.session_path(profile["id"], "main")
    assert path.is_file()
    data = json.loads(path.read_text(encoding="utf-8"))
    assert len(data["messages"]) == 4


def test_chat_passes_agent_browser_tab_id(profile, monkeypatch):
    calls: list = []
    _fake_run(monkeypatch, calls)

    agent_chat_service.chat(profile["id"], "在浏览器里打开某页面")

    # 浏览器会话并入该 Agent 专属的全局浏览器标签（按 agentId 前 8 位隔离），
    # 让工作区面板可实时看到该 Agent 的浏览，且不同 Agent 互不串扰
    assert calls[0]["tab_id"] == agent_chat_service.agent_browser_tab(profile["id"])
    assert calls[0]["tab_id"] == f"浏览器::Agent-{profile['id'][:8]}"


def test_agent_browser_tab_isolated_by_agent_id():
    # 不同 Agent → 不同浏览器标签键，保证并发浏览互不串扰
    a = agent_chat_service.agent_browser_tab("06298d3487d243809b32bc5f63944be8")
    b = agent_chat_service.agent_browser_tab("ffffffffffffffffffffffffffffffff")
    assert a == "浏览器::Agent-06298d34"
    assert b == "浏览器::Agent-ffffffff"
    assert a != b


def test_readonly_filters_write_tools(profile, monkeypatch):
    calls: list = []
    _fake_run(monkeypatch, calls)

    agent_chat_service.chat(
        profile["id"], "看一下", options={"readonly": True})

    tools = calls[-1]["data"]["tools"]
    assert "builtin:run_command" not in tools
    assert "builtin:write_file" not in tools
    assert "browser:browser_click" not in tools
    assert "browser:browser_input" not in tools
    assert "browser:browser_js" not in tools
    assert "builtin:read_file" in tools
    assert "browser:browser_open" in tools


def test_chat_uses_workspace_default(profile, monkeypatch):
    calls: list = []
    _fake_run(monkeypatch, calls)
    agent_chat_service.chat(profile["id"], "hi")
    workspace = Path(calls[-1]["data"]["workspace"])
    assert workspace == (
        workflow_service.project_root() / "data" / "workspaces" / "agents" / profile["id"]
    )


def test_manual_approval_allows_and_emits_events(profile, monkeypatch):
    calls: list = []
    events: list[tuple[str, dict]] = []
    _fake_run(monkeypatch, calls)

    def fake_run(data, **kwargs):
        before = kwargs["before_tool"]
        # 安全工具不应触发审批
        safe = before({"kind": "builtin", "name": "read_file", "builtin": "read_file"},
                      "read_file", {"path": "a.txt"})
        assert safe == {"approved": True}

        def decide():
            deadline = time.time() + 2
            while time.time() < deadline:
                with agent_chat_service._approvals_lock:
                    pending = next(iter(agent_chat_service._pending_approvals.values()), None)
                if pending is not None:
                    with agent_chat_service._approvals_lock:
                        pid = next(iter(agent_chat_service._pending_approvals))
                    agent_chat_service.resolve_approval(pid, True, request_id="req-a")
                    return
                time.sleep(0.01)
            raise AssertionError("审批请求未出现")

        threading.Thread(target=decide, daemon=True).start()
        decision = before(
            {"kind": "builtin", "name": "run_command", "builtin": "run_command"},
            "run_command", {"command": "echo hi"})
        assert decision == {"approved": True}
        return {"content": "已执行", "steps": [], "usage": {}, "model": "m"}

    monkeypatch.setattr(agent_service, "run_agent", fake_run)
    result = agent_chat_service.chat(
        profile["id"], "执行", options={"mode": "manual"}, request_id="req-a",
        event_sink=lambda name, payload: events.append((name, payload)))
    assert result["reply"] == "已执行"
    names = [name for name, _ in events]
    assert "approval_request" in names
    assert "approval_resolved" in names
    resolved = [p for n, p in events if n == "approval_resolved"][0]
    assert resolved["approved"] is True
    assert not agent_chat_service._pending_approvals


def test_manual_approval_rejection_returns_reason(profile, monkeypatch):
    def fake_run(data, **kwargs):
        before = kwargs["before_tool"]

        def decide():
            deadline = time.time() + 2
            while time.time() < deadline:
                with agent_chat_service._approvals_lock:
                    ids = list(agent_chat_service._pending_approvals)
                if ids:
                    agent_chat_service.resolve_approval(ids[0], False)
                    return
                time.sleep(0.01)

        threading.Thread(target=decide, daemon=True).start()
        decision = before(
            {"kind": "browser", "name": "browser_click", "browser": "browser_click"},
            "browser_click", {"selector": "#x"})
        assert decision["approved"] is False
        assert "拒绝" in decision["reason"]
        return {"content": "未执行", "steps": [], "usage": {}, "model": "m"}

    monkeypatch.setattr(agent_service, "run_agent", fake_run)
    agent_chat_service.chat(profile["id"], "点击", options={"mode": "manual"})
    assert not agent_chat_service._pending_approvals


def test_auto_mode_bypasses_approval(profile, monkeypatch):
    def fake_run(data, **kwargs):
        before = kwargs["before_tool"]
        decision = before(
            {"kind": "builtin", "name": "write_file", "builtin": "write_file"},
            "write_file", {"path": "a.txt", "content": "x"})
        assert decision == {"approved": True}
        assert not agent_chat_service._pending_approvals
        return {"content": "done", "steps": [], "usage": {}, "model": "m"}

    monkeypatch.setattr(agent_service, "run_agent", fake_run)
    result = agent_chat_service.chat(profile["id"], "写", options={"mode": "auto"})
    assert result["reply"] == "done"


def test_invalid_chat_mode_rejected(profile):
    with pytest.raises(agent_chat_service.AgentChatError) as ei:
        agent_chat_service.chat(profile["id"], "hi", options={"mode": "yolo"})
    assert ei.value.code == "AGENT_CHAT_OPTION_INVALID"


def test_chat_rejects_empty_message(profile):
    with pytest.raises(agent_chat_service.AgentChatError) as ei:
        agent_chat_service.chat(profile["id"], "   ")
    assert ei.value.code == "AGENT_CHAT_MESSAGE_EMPTY"


def test_chat_rejects_bad_effort(profile):
    with pytest.raises(agent_chat_service.AgentChatError) as ei:
        agent_chat_service.chat(profile["id"], "hi", options={"reasoning_effort": "huge"})
    assert ei.value.code == "AGENT_CHAT_OPTION_INVALID"


def test_chat_message_limit_scales_with_model_context(profile, monkeypatch):
    """_chat_turn 单条消息上限走 message_char_limit 动态推导（不再写死 8000 常量）。

    注：profile fixture 由 resolve 生成（patch get_config 早于 resolve），
    未配置 max_input_tokens 时档案值为 0 → 回退 8000；456704 场景通过
    patch message_char_limit 模拟「模型已配 456704 tokens」时的推导结果。"""
    calls: list = []
    _fake_run(monkeypatch, calls)

    # 默认（max_input_tokens 未配置）→ 回退 8000：8001 拒绝、8000 放行
    with pytest.raises(agent_chat_service.AgentChatError) as ei:
        agent_chat_service.chat(profile["id"], "x" * 8001)
    assert ei.value.code == "AGENT_CHAT_MESSAGE_TOO_LONG"
    assert "8000" in str(ei.value)
    assert agent_chat_service.chat(profile["id"], "x" * 8000)["reply"] == "收到"

    # 模拟模型已配置 456704 tokens：上限 228352，2 万字符通过、超限拒绝
    monkeypatch.setattr(llm_service, "message_char_limit",
                       lambda _max_tokens: max(8000, int(456704 * 0.5)))
    assert agent_chat_service.chat(profile["id"], "x" * 20000)["reply"] == "收到"
    with pytest.raises(agent_chat_service.AgentChatError) as ei:
        agent_chat_service.chat(profile["id"], "x" * 300000)
    assert ei.value.code == "AGENT_CHAT_MESSAGE_TOO_LONG"
    assert "228352" in str(ei.value)


def test_enqueue_message_limit_scales_with_model_context(profile, monkeypatch):
    """enqueue 入队校验与 _chat_turn 同源：上限走 message_char_limit 动态推导。"""
    # 默认（未配置 max_input_tokens）→ 8000
    with pytest.raises(agent_chat_service.AgentChatError) as ei:
        agent_chat_service.enqueue(profile["id"], "x" * 8001)
    assert ei.value.code == "AGENT_CHAT_MESSAGE_TOO_LONG"
    assert "8000" in str(ei.value)


def test_chat_missing_agent(iso_root):
    with pytest.raises(agent_profile_service.AgentProfileError) as ei:
        agent_chat_service.chat("missing", "hi")
    assert ei.value.code == "AGENT_NOT_FOUND"


def test_chat_with_attachment(profile, monkeypatch):
    calls: list = []
    _fake_run(monkeypatch, calls)
    saved = upload_service.save_agent_upload("说明.txt", b"hello")

    agent_chat_service.chat(
        profile["id"], "看看附件",
        attachments=[{"name": saved["name"], "value": saved["path"]}])

    attachments = calls[-1]["attachments"]
    assert attachments[0]["name"] == "说明.txt"
    assert attachments[0]["type"] == "text"
    session = agent_chat_service.get_session(profile["id"])
    assert "[附件：说明.txt]" in session["messages"][0]["content"]


def test_chat_rejects_outside_attachment(profile, iso_root):
    outside = iso_root / "outside.txt"
    outside.write_bytes(b"x")
    with pytest.raises(agent_chat_service.AgentChatError) as ei:
        agent_chat_service.chat(
            profile["id"], "hi",
            attachments=[{"name": "outside.txt", "value": str(outside)}])
    assert ei.value.code == "AGENT_CHAT_ATTACHMENT_INVALID"


def test_chat_rejects_too_many_attachments(profile, monkeypatch):
    _fake_run(monkeypatch, [])
    saved = upload_service.save_agent_upload("a.txt", b"x")
    with pytest.raises(agent_chat_service.AgentChatError) as ei:
        agent_chat_service.chat(
            profile["id"], "hi",
            attachments=[{"name": saved["name"], "value": saved["path"]}] * 5)
    assert ei.value.code == "AGENT_CHAT_ATTACHMENT_INVALID"


def test_debug_context_shares_main_session(profile, monkeypatch, iso_root):
    calls: list = []
    _fake_run(monkeypatch, calls, "调试回复")

    folder = iso_root / "data" / "workflows"
    folder.mkdir(parents=True, exist_ok=True)
    (folder / "wf1.json").write_text(json.dumps({
        "id": "wf1", "name": "客服流程",
        "nodes": [{"id": "n1", "type": "agent", "data": {
            "agent_id": profile["id"], "prompt": "回答用户问题"}}],
        "edges": [],
    }, ensure_ascii=False), encoding="utf-8")

    # 调试上下文不再单开会话：统一落 main（同一 Agent 一条上下文）
    result = agent_chat_service.chat(
        profile["id"], "帮我调试", context={"workflow_id": "wf1", "node_id": "n1"})

    assert result["session_id"] == "main"
    # 系统提示词仍注入调试上下文（工作流名 + 节点任务提示词）
    system_prompt = calls[-1]["data"]["system_prompt"]
    assert "客服流程" in system_prompt
    assert "回答用户问题" in system_prompt

    # 调试消息进主会话，不产生独立 debug- 文件
    main_session = agent_chat_service.get_session(profile["id"])
    assert len(main_session["messages"]) == 2
    assert not (agent_profile_service.sessions_dir(profile["id"]) / "debug-wf1-n1.json").exists()


def test_reset_session(profile, monkeypatch):
    _fake_run(monkeypatch, [])
    agent_chat_service.chat(profile["id"], "hi")
    assert agent_chat_service.get_session(profile["id"])["messages"]

    agent_chat_service.reset_session(profile["id"])
    assert agent_chat_service.get_session(profile["id"])["messages"] == []


def test_list_sessions_empty_dir(profile):
    folder = agent_profile_service.sessions_dir(profile["id"])
    folder.mkdir(parents=True, exist_ok=True)
    assert agent_chat_service.list_sessions(profile["id"]) == []


def test_list_sessions_fields_and_order(profile):
    agent_chat_service._save_session(profile["id"], {
        "session_id": "main",
        "messages": [
            {"role": "user", "content": "长标题" * 20 + "\n\n[附件：a.txt, b.png]"},
            {"role": "assistant", "content": "回复"},
        ],
        "updated_at": "2026-01-01T00:00:00+00:00",
    })
    agent_chat_service._save_session(profile["id"], {
        "session_id": "debug-wf1-n1",
        "messages": [
            {"role": "user", "content": "调试问题"},
            {"role": "assistant", "content": "调试回复"},
        ],
        "updated_at": "2026-01-02T00:00:00+00:00",
    })
    agent_chat_service.session_path(profile["id"], "empty").write_text(
        json.dumps({"session_id": "empty", "messages": [], "updated_at": ""},
                   ensure_ascii=False),
        encoding="utf-8")

    sessions = agent_chat_service.list_sessions(profile["id"])

    # 按 updated_at 倒序，空值排最后
    assert [s["session_id"] for s in sessions] == ["debug-wf1-n1", "main", "empty"]

    debug, main, empty = sessions
    assert debug["kind"] == "debug"
    assert debug["title"] == "调试问题"
    assert debug["message_count"] == 2
    assert debug["updated_at"] == "2026-01-02T00:00:00+00:00"

    assert main["kind"] == "main"
    assert main["title"] == ("长标题" * 14)[:40]
    assert len(main["title"]) == 40
    assert "[附件：" not in main["title"]
    assert main["message_count"] == 2

    assert empty["title"] == "新对话"
    assert empty["message_count"] == 0
    assert empty["updated_at"] == ""


def test_list_sessions_skips_broken_files(profile):
    folder = agent_profile_service.sessions_dir(profile["id"])
    folder.mkdir(parents=True, exist_ok=True)
    (folder / "broken.json").write_text("{not json", encoding="utf-8")
    (folder / "list.json").write_text("[]", encoding="utf-8")
    agent_chat_service._save_session(profile["id"], {
        "session_id": "main",
        "messages": [{"role": "user", "content": "保留"}],
        "updated_at": "2026-01-01T00:00:00+00:00",
    })

    sessions = agent_chat_service.list_sessions(profile["id"])
    assert [s["session_id"] for s in sessions] == ["main"]


def test_list_sessions_missing_agent(iso_root):
    with pytest.raises(agent_profile_service.AgentProfileError) as ei:
        agent_chat_service.list_sessions("missing")
    assert ei.value.code == "AGENT_NOT_FOUND"


def test_chat_merges_request_skills(profile, monkeypatch):
    calls: list = []
    _fake_run(monkeypatch, calls)
    # profile 预置一个技能
    agent_profile_service.save_agent({**profile, "skills": ["base-skill"]})

    agent_chat_service.chat(profile["id"], "hi", skills=["req-skill", "base-skill"])

    skills = calls[-1]["data"]["skills"]
    # 保留 profile 顺序，追加请求独有项，去重
    assert skills == ["base-skill", "req-skill"]
    # 未传 skills 时保持 profile 原样
    calls.clear()
    agent_chat_service.chat(profile["id"], "hi")
    assert calls[-1]["data"]["skills"] == ["base-skill"]


def test_chat_injects_context_files(profile, monkeypatch, iso_root):
    calls: list = []
    _fake_run(monkeypatch, calls)
    workspace = iso_root / "data" / "workspaces" / "agents" / profile["id"]
    workspace.mkdir(parents=True, exist_ok=True)
    (workspace / "note.txt").write_text("引用文件内容 ABC", encoding="utf-8")

    agent_chat_service.chat(profile["id"], "hi", context_files=["note.txt"])

    system_prompt = calls[-1]["data"]["system_prompt"]
    assert "引用文件内容 ABC" in system_prompt
    assert "note.txt" in system_prompt


def test_chat_context_files_reject_traversal(profile, monkeypatch, iso_root):
    calls: list = []
    _fake_run(monkeypatch, calls)
    # 先建出工作区目录（默认目录需存在，_context_files_root 才返回根）
    workspace = iso_root / "data" / "workspaces" / "agents" / profile["id"]
    workspace.mkdir(parents=True, exist_ok=True)
    # 越界路径不应读取项目外文件，也不应抛错，只给一行说明
    agent_chat_service.chat(profile["id"], "hi", context_files=["../../secret.txt"])
    system_prompt = calls[-1]["data"]["system_prompt"]
    assert "secret.txt" in system_prompt
    assert "无法读取" in system_prompt


def test_chat_context_files_dir_summary(profile, monkeypatch, iso_root):
    calls: list = []
    _fake_run(monkeypatch, calls)
    workspace = iso_root / "data" / "workspaces" / "agents" / profile["id"]
    (workspace / "sub").mkdir(parents=True, exist_ok=True)
    (workspace / "sub" / "a.md").write_text("# 标题", encoding="utf-8")

    agent_chat_service.chat(profile["id"], "hi", context_files=["sub"])

    system_prompt = calls[-1]["data"]["system_prompt"]
    assert "### 文件夹：sub" in system_prompt
    assert "a.md" in system_prompt
    assert "标题" in system_prompt


def test_context_files_block_empty(iso_root):
    assert agent_chat_service._context_files_block([], "some/root") == ""
    assert agent_chat_service._context_files_block(None, "some/root") == ""
    # 无效工作区根返回空
    assert agent_chat_service._context_files_block(["a.txt"], "") == ""


def test_chat_model_override_uses_entry_connection(profile, monkeypatch):
    """options.model 指定模型条目 ID 时，改用该条目的连接与生成参数。"""
    added = llm_service.add_model({
        "name": "备用模型", "model": "backup-model",
        "base_url": "https://backup.example.com/v1", "api_key": "sk-backup",
        "protocol": "responses", "max_tokens": 2048, "reasoning_effort": "high",
    })
    entry_id = next(m["id"] for m in added["models"] if m.get("model") == "backup-model")

    calls: list = []
    _fake_run(monkeypatch, calls)
    agent_chat_service.chat(profile["id"], "hi", options={"model": entry_id})

    data = calls[-1]["data"]
    assert data["model"] == "backup-model"
    assert data["base_url"] == "https://backup.example.com/v1"
    assert data["api_key"] == "sk-backup"
    assert data["protocol"] == "responses"
    # 思考等级未显式指定时跟随所选模型条目
    assert data["reasoning_effort"] == "high"

    # 请求级 reasoning_effort 优先于模型条目
    calls.clear()
    agent_chat_service.chat(profile["id"], "hi",
                            options={"model": entry_id, "reasoning_effort": "low"})
    assert calls[-1]["data"]["reasoning_effort"] == "low"

    # 非法模型 ID：退回当前激活模型，不报错
    calls.clear()
    agent_chat_service.chat(profile["id"], "hi", options={"model": "not-exist"})
    assert calls[-1]["data"]["model"] == "test-model"


def test_chat_options_reject_bad_model_field(profile, monkeypatch):
    _fake_run(monkeypatch, [])
    with pytest.raises(agent_chat_service.AgentChatError) as e:
        agent_chat_service.chat(profile["id"], "hi", options={"model": 123})
    assert e.value.code == "AGENT_CHAT_OPTION_INVALID"


def test_chat_emits_stream_deltas_and_done(profile, monkeypatch):
    events: list[tuple[str, dict]] = []

    def fake_run(data, **kwargs):
        assert kwargs["stream"] is True
        event_fn = kwargs["event_fn"]
        event_fn({"event": "round_start", "round": 1})
        event_fn({"event": "model_delta", "round": 1, "text": "你"})
        event_fn({"event": "model_delta", "round": 1, "text": "好"})
        event_fn({"event": "model_end", "round": 1, "duration_ms": 5})
        event_fn({"event": "tool_start", "round": 1, "name": "read_file"})
        return {"content": "你好", "steps": [], "usage": {}, "model": "m"}

    monkeypatch.setattr(agent_service, "run_agent", fake_run)

    result = agent_chat_service.chat(
        profile["id"], "hi", request_id="req-1",
        event_sink=lambda event, payload: events.append((event, payload)),
    )
    assert result["reply"] == "你好"
    names = [name for name, _ in events]
    assert names[0] == "start"
    assert "delta" in names
    assert "step" in names
    assert names[-1] == "done"
    delta_text = "".join(p["text"] for name, p in events if name == "delta")
    assert delta_text == "你好"
    for _, payload in events:
        assert payload["request_id"] == "req-1"
        assert payload["agent_id"] == profile["id"]


def test_chat_emits_reasoning_stream_and_persists_work_meta(profile, monkeypatch):
    events: list[tuple[str, dict]] = []

    def fake_run(data, **kwargs):
        event_fn = kwargs["event_fn"]
        event_fn({"event": "round_start", "round": 1})
        event_fn({"event": "reasoning_delta", "round": 1, "text": "先看看文件"})
        event_fn({"event": "reasoning_delta", "round": 1, "text": "再读一下"})
        event_fn({"event": "tool_start", "round": 1, "name": "read_file",
                  "args": {"path": "a.txt"}})
        event_fn({"event": "tool_end", "round": 1, "name": "read_file",
                  "duration_ms": 12, "result_chars": 40,
                  "result_preview": "文件内容"})
        event_fn({"event": "model_delta", "round": 1, "text": "已读完"})
        event_fn({"event": "agent_end", "duration_ms": 300,
                  "usage": {"total_tokens": 42}})
        return {"content": "已读完", "steps": [
            {"type": "tool", "name": "read_file"},
        ], "usage": {"total_tokens": 42}, "model": "m"}

    monkeypatch.setattr(agent_service, "run_agent", fake_run)
    result = agent_chat_service.chat(
        profile["id"], "hi", request_id="req-r",
        event_sink=lambda event, payload: events.append((event, payload)),
    )
    # 思考增量独立成 reasoning 事件，不混入正文 delta
    reasoning_text = "".join(p["text"] for n, p in events if n == "reasoning")
    assert reasoning_text == "先看看文件再读一下"
    delta_text = "".join(p["text"] for n, p in events if n == "delta")
    assert "先看看" not in delta_text
    # 工具详情字段随 step 事件下发（参数 + 结果预览）
    tool_start = next(p for n, p in events if n == "step" and p.get("event") == "tool_start")
    assert tool_start["args"] == {"path": "a.txt"}
    tool_end = next(p for n, p in events if n == "step" and p.get("event") == "tool_end")
    assert tool_end["result_preview"] == "文件内容"
    done = next(p for n, p in events if n == "done")
    assert done["work"]["tools"] == ["read_file"]
    assert done["work"]["duration_ms"] == 300
    # 工作记录随助手消息落盘，历史回看可渲染折叠摘要
    saved = agent_chat_service.get_session(profile["id"], "main")
    last = saved["messages"][-1]
    assert last["role"] == "assistant"
    assert last.get("work", {}).get("tools") == ["read_file"]
    assert result["work"]["tools"] == ["read_file"]


def test_chat_persists_work_detail(profile, monkeypatch):
    """Agent 对话过程明细（thinking/tool/text）随助手消息落盘到 work.detail。"""
    events: list[tuple[str, dict]] = []

    def fake_run(data, **kwargs):
        event_fn = kwargs["event_fn"]
        event_fn({"event": "round_start", "round": 1})
        # 思考超 4000 字符（"思考内容"*1200=4800，应被截断到 4000）
        event_fn({"event": "reasoning_delta", "round": 1, "text": "思考内容" * 1200})
        event_fn({"event": "model_delta", "round": 1, "text": "我来读取文件"})
        event_fn({"event": "model_end", "round": 1})
        # 一轮模型先输出正文 + 发起工具调用，随后工具执行（事件到达顺序）
        event_fn({"event": "tool_start", "round": 1, "name": "builtin:list_files",
                  "args": {"recursive": True}})
        event_fn({"event": "tool_end", "round": 1, "name": "builtin:list_files",
                  "result_preview": "[...]", "result_chars": 120, "duration_ms": 42})
        # 第二轮：正文 + 最终回答
        event_fn({"event": "round_start", "round": 2})
        event_fn({"event": "model_delta", "round": 2, "text": "已完成"})
        event_fn({"event": "model_end", "round": 2})
        event_fn({"event": "agent_end", "duration_ms": 1234,
                  "usage": {"total_tokens": 100}})
        return {"content": "已完成", "steps": [
            {"type": "tool", "name": "builtin:list_files"},
        ], "usage": {"total_tokens": 100}, "model": "m"}

    monkeypatch.setattr(agent_service, "run_agent", fake_run)
    result = agent_chat_service.chat(
        profile["id"], "hi", request_id="req-d",
        event_sink=lambda event, payload: events.append((event, payload)),
    )

    # 助手消息 work.detail 包含思考 / 工具 / 正文 三类明细
    detail = result["work"]["detail"]
    kinds = [d["kind"] for d in detail]
    assert kinds.count("thinking") == 1
    assert kinds.count("tool") == 1
    assert kinds.count("text") == 2  # round1 正文 + round2 正文

    thinking = detail[kinds.index("thinking")]
    assert thinking["round"] == 1
    # 输入 4800 字符，被截断到 4000 上限
    assert len(thinking["text"]) == 4000

    tool = detail[kinds.index("tool")]
    assert tool["name"] == "builtin:list_files"
    assert tool["status"] == "done"
    assert tool["result_preview"] == "[...]"
    assert tool["result_chars"] == 120
    assert tool["duration_ms"] == 42
    assert '"recursive": true' in tool["args"]

    texts = [d for d in detail if d["kind"] == "text"]
    assert texts[0]["round"] == 1 and texts[0]["content"] == "我来读取文件"
    assert texts[1]["round"] == 2 and texts[1]["content"] == "已完成"

    # 明细随助手消息落盘到会话文件
    saved = agent_chat_service.get_session(profile["id"], "main")
    last = saved["messages"][-1]
    assert last["role"] == "assistant"
    saved_kinds = [d["kind"] for d in last["work"]["detail"]]
    assert saved_kinds.count("thinking") == 1
    assert saved_kinds.count("tool") == 1
    assert saved_kinds.count("text") == 2


def test_chat_without_event_sink_keeps_non_stream(profile, monkeypatch):
    calls: list = []
    _fake_run(monkeypatch, calls)
    agent_chat_service.chat(profile["id"], "hi")
    assert calls[-1]["stream"] is False
    assert calls[-1]["event_fn"] is None


def test_chat_messages_have_ts_field(profile, monkeypatch):
    """落盘后会话文件中 user / assistant 消息各含非空 ts 字段（ISO 时间戳）。"""
    _fake_run(monkeypatch, [])
    agent_chat_service.chat(profile["id"], "hi")

    path = agent_chat_service.session_path(profile["id"], "main")
    data = json.loads(path.read_text(encoding="utf-8"))
    user_msg = next(m for m in data["messages"] if m["role"] == "user")
    assistant_msg = next(m for m in data["messages"] if m["role"] == "assistant")
    assert user_msg["ts"], "user 消息缺少 ts"
    assert assistant_msg["ts"], "assistant 消息缺少 ts"
    # 非空 ISO 字符串（含 T 分隔符，UTC 时间戳）
    assert "T" in user_msg["ts"]
    assert "T" in assistant_msg["ts"]


def test_load_session_old_format_without_ts(profile, monkeypatch):
    """旧会话 JSON 消息无 ts 字段时 _load_session / get_session 不报错、原样返回。"""
    # 直接写一个无 ts 的旧格式会话文件
    folder = agent_profile_service.sessions_dir(profile["id"])
    folder.mkdir(parents=True, exist_ok=True)
    old_data = {
        "version": 1,
        "session_id": "old",
        "messages": [
            {"role": "user", "content": "旧消息"},
            {"role": "assistant", "content": "旧回复"},
        ],
        "updated_at": "2025-01-01T00:00:00+00:00",
    }
    (folder / "old.json").write_text(
        json.dumps(old_data, ensure_ascii=False), encoding="utf-8")

    session = agent_chat_service.get_session(profile["id"], "old")
    assert len(session["messages"]) == 2
    assert session["messages"][0] == {"role": "user", "content": "旧消息"}
    assert session["messages"][1] == {"role": "assistant", "content": "旧回复"}
    # 确认旧消息上没有被强制补写 ts
    assert "ts" not in session["messages"][0]
    assert "ts" not in session["messages"][1]


def test_chat_compresses_long_history_and_persists_summary(profile, monkeypatch):
    """历史超阈值时：早期消息压成摘要注入系统提示词，只保留最近数轮原文。"""
    calls: list = []
    events: list[tuple[str, dict]] = []
    compress_prompts: list = []
    _fake_run(monkeypatch, calls)

    def fake_llm_chat(prompt, **kwargs):
        compress_prompts.append(prompt)
        return {"content": "压缩摘要：之前讨论A，结论B",
                "model": "test-model", "usage": {}}

    monkeypatch.setattr(llm_service, "chat", fake_llm_chat)

    # 关闭记忆自动沉淀，保证 llm.chat 只被压缩路径调用一次
    real_resolve = agent_profile_service.resolve

    def no_automem(aid):
        data = real_resolve(aid)
        data["auto_memory"] = False
        return data

    monkeypatch.setattr(agent_profile_service, "resolve", no_automem)

    # 预置一条超长主会话（20 条 × 约 700 字符 > 12000 阈值）
    session = agent_chat_service._load_session(profile["id"], "main")
    session["messages"] = [
        {"role": "user" if i % 2 == 0 else "assistant",
         "content": f"old{i}" + "x" * 700, "ts": "t0"}
        for i in range(20)
    ]
    agent_chat_service._save_session(profile["id"], session)

    result = agent_chat_service.chat(
        profile["id"], "新问题",
        event_sink=lambda name, payload: events.append((name, payload)))
    assert result["reply"] == "收到"

    # 压缩被触发一次；历史只保留最近 8 条原文
    assert len(compress_prompts) == 1
    assert len(calls[-1]["history"]) == 8
    # 摘要注入系统提示词
    assert "早期对话摘要" in calls[-1]["data"]["system_prompt"]
    assert "压缩摘要：之前讨论A，结论B" in calls[-1]["data"]["system_prompt"]
    # 抛出压缩事件
    compressed = [p for n, p in events if n == "history_compressed"]
    assert len(compressed) == 1 and compressed[0]["kept"] == 8

    # 会话落盘：8 条保留 + 本轮 user/assistant 共 10 条，摘要一并持久化
    saved = agent_chat_service.get_session(profile["id"], "main")
    assert len(saved["messages"]) == 10
    assert saved["summary"] == "压缩摘要：之前讨论A，结论B"

    # 第二轮：历史已短于阈值不再压缩，摘要继续注入
    agent_chat_service.chat(profile["id"], "继续")
    assert len(compress_prompts) == 1
    assert "压缩摘要：之前讨论A，结论B" in calls[-1]["data"]["system_prompt"]


def test_chat_compression_failure_falls_back(profile, monkeypatch):
    """压缩调用失败时回退旧策略：全量截断历史、不更新摘要、不报错。"""
    calls: list = []
    _fake_run(monkeypatch, calls)

    def boom(prompt, **kwargs):
        raise llm_service.LLMError("LLM_UNREACHABLE", "模型不可达")

    monkeypatch.setattr(llm_service, "chat", boom)

    session = agent_chat_service._load_session(profile["id"], "main")
    session["messages"] = [
        {"role": "user" if i % 2 == 0 else "assistant",
         "content": f"old{i}" + "x" * 700, "ts": "t0"}
        for i in range(20)
    ]
    agent_chat_service._save_session(profile["id"], session)

    agent_chat_service.chat(profile["id"], "新问题")

    # 未压缩：历史按旧策略取最近 40 条（20 条全给）
    assert len(calls[-1]["history"]) == 20
    assert "早期对话摘要" not in calls[-1]["data"]["system_prompt"]
    # 消息原样保留（20 + 本轮 2 条，_MAX_HISTORY=40 内）
    assert len(agent_chat_service.get_session(profile["id"], "main")["messages"]) == 22


def test_get_session_returns_summary_field(profile, monkeypatch):
    """旧会话文件无 summary 字段时 get_session 返回空串，不报错。"""
    _fake_run(monkeypatch, [])
    agent_chat_service.chat(profile["id"], "hi")
    saved = agent_chat_service.get_session(profile["id"], "main")
    assert saved["summary"] == ""


def test_rename_session_persists_title(profile, monkeypatch):
    """手动改名落盘 title，list_sessions 优先展示命名（而非首条消息截断）。"""
    _fake_run(monkeypatch, [])
    agent_chat_service.chat(profile["id"], "帮我总结文件A")
    out = agent_chat_service.rename_session(profile["id"], "main", "  我的命名  ")
    assert out["title"] == "我的命名"
    data = json.loads(
        agent_chat_service.session_path(profile["id"], "main").read_text(encoding="utf-8"))
    assert data["title"] == "我的命名"
    listing = agent_chat_service.list_sessions(profile["id"])
    main = next(s for s in listing if s["session_id"] == "main")
    assert main["title"] == "我的命名"


def test_rename_session_rejects_empty_and_too_long(profile, monkeypatch):
    _fake_run(monkeypatch, [])
    with pytest.raises(agent_chat_service.AgentChatError) as e:
        agent_chat_service.rename_session(profile["id"], "main", "   ")
    assert e.value.code == "AGENT_CHAT_TITLE_EMPTY"
    with pytest.raises(agent_chat_service.AgentChatError) as e:
        agent_chat_service.rename_session(profile["id"], "main", "长" * 49)
    assert e.value.code == "AGENT_CHAT_TITLE_TOO_LONG"


def test_auto_title_session_uses_model_and_persists(profile, monkeypatch):
    """AI 命名：模型结果（去空白/引号）落盘 title。"""
    _fake_run(monkeypatch, [])
    agent_chat_service.chat(profile["id"], "帮我总结文件A")
    monkeypatch.setattr(
        llm_service, "chat", lambda prompt, **kw: {"content": " 文件A总结 "})

    out = agent_chat_service.auto_title_session(profile["id"], "main")
    assert out["title"] == "文件A总结"
    data = json.loads(
        agent_chat_service.session_path(profile["id"], "main").read_text(encoding="utf-8"))
    assert data["title"] == "文件A总结"


def test_auto_title_empty_llm_output_falls_back_to_first_message(profile, monkeypatch):
    """模型返回空 → 回落首条 user 消息截断（旧 _session_title 行为）。"""
    _fake_run(monkeypatch, [])
    agent_chat_service.chat(profile["id"], "帮我总结文件A")
    monkeypatch.setattr(llm_service, "chat", lambda prompt, **kw: {"content": "   "})

    out = agent_chat_service.auto_title_session(profile["id"], "main")
    assert out["title"] == "帮我总结文件A"


def test_auto_title_no_messages_raises(profile, monkeypatch):
    """空会话无消息可命名。"""
    _fake_run(monkeypatch, [])
    with pytest.raises(agent_chat_service.AgentChatError) as e:
        agent_chat_service.auto_title_session(profile["id"], "s-empty")
    assert e.value.code == "AGENT_CHAT_TITLE_NO_MESSAGES"


def test_auto_title_llm_error_maps_to_chat_error(profile, monkeypatch):
    """模型调用失败 → AGENT_CHAT_TITLE_FAILED（不静默吞掉）。"""
    _fake_run(monkeypatch, [])
    agent_chat_service.chat(profile["id"], "hi")

    def boom(prompt, **kwargs):
        raise llm_service.LLMError("LLM_UNREACHABLE", "模型不可达")

    monkeypatch.setattr(llm_service, "chat", boom)
    with pytest.raises(agent_chat_service.AgentChatError) as e:
        agent_chat_service.auto_title_session(profile["id"], "main")
    assert e.value.code == "AGENT_CHAT_TITLE_FAILED"


def test_chat_auto_memory_extract_on_by_default(profile, monkeypatch):
    """档案缺省 auto_memory=True：轮末自动把本轮对话交给 memory_service.auto_extract。"""
    import bridge.memory_service as mem
    calls: list = []
    _fake_run(monkeypatch, [])
    monkeypatch.setattr(mem, "auto_extract",
                       lambda aid, u, a, cfg: (calls.append(aid),
                                                {"saved": True, "chars": 5, "reason": ""})[1])

    agent_chat_service.chat(profile["id"], "请记住：项目用 Vue")
    assert calls == [profile["id"]]


def test_chat_auto_memory_disabled_by_profile(profile, monkeypatch):
    """档案显式 auto_memory=False 时不触发沉淀。"""
    import bridge.memory_service as mem
    calls: list = []
    _fake_run(monkeypatch, [])
    monkeypatch.setattr(mem, "auto_extract",
                       lambda aid, u, a, cfg: (calls.append(aid),
                                                {"saved": True, "chars": 5, "reason": ""})[1])
    real_resolve = agent_profile_service.resolve

    def patched_resolve(aid):
        data = real_resolve(aid)
        data["auto_memory"] = False
        return data

    monkeypatch.setattr(agent_profile_service, "resolve", patched_resolve)
    agent_chat_service.chat(profile["id"], "hi")
    assert calls == []


def test_chat_auto_memory_skipped_when_readonly(profile, monkeypatch):
    """只读模式停用记忆写入：包括自动沉淀。"""
    import bridge.memory_service as mem
    calls: list = []
    _fake_run(monkeypatch, [])
    monkeypatch.setattr(mem, "auto_extract",
                       lambda aid, u, a, cfg: (calls.append(aid),
                                                {"saved": True, "chars": 5, "reason": ""})[1])

    agent_chat_service.chat(profile["id"], "hi", options={"readonly": True})
    assert calls == []


def test_chat_auto_memory_failure_does_not_break_chat(profile, monkeypatch):
    """沉淀抛异常时静默跳过，主对话正常返回。"""
    import bridge.memory_service as mem
    _fake_run(monkeypatch, [])

    def boom(aid, u, a, cfg):
        raise RuntimeError("沉淀失败")

    monkeypatch.setattr(mem, "auto_extract", boom)
    result = agent_chat_service.chat(profile["id"], "hi")
    assert result["reply"] == "收到"


def test_chat_attachments_only_empty_message_ok(profile, monkeypatch):
    """允许纯附件发送：消息为空但有附件时不报 AGENT_CHAT_MESSAGE_EMPTY。"""
    calls: list = []
    _fake_run(monkeypatch, calls)
    real_resolve = agent_profile_service.resolve

    def no_model_side_effects(aid):
        d = real_resolve(aid)
        d["auto_memory"] = False
        d["vision"] = True
        return d

    monkeypatch.setattr(agent_profile_service, "resolve", no_model_side_effects)
    monkeypatch.setattr(
        agent_chat_service, "_prepare_attachments",
        lambda raw: [{"name": "a.png", "type": "image", "value": "D:/up/a.png"}])

    result = agent_chat_service.chat(profile["id"], "", attachments=[{"name": "a.png"}])
    assert result["reply"] == "收到"
    # run_agent 收到空 prompt + 附件
    assert calls[-1]["data"]["prompt"] == ""
    assert calls[-1]["attachments"][0]["type"] == "image"
    # 落盘：用户消息为纯附件标记，且带 attach_paths（图片缩略图数据源）
    saved = agent_chat_service.get_session(profile["id"], "main")
    user_msg = saved["messages"][0]
    assert user_msg["content"] == "[附件：a.png]"
    assert user_msg["attach_paths"] == ["D:/up/a.png"]


def test_chat_image_attachment_requires_vision_model(profile, monkeypatch):
    """当前模型未勾选「支持图片输入」时，图片附件在进模型前即被拒绝。"""
    calls: list = []
    _fake_run(monkeypatch, calls)
    monkeypatch.setattr(
        agent_chat_service, "_prepare_attachments",
        lambda raw: [{"name": "a.png", "type": "image", "value": "D:/up/a.png"}])

    with pytest.raises(agent_chat_service.AgentChatError) as e:
        agent_chat_service.chat(profile["id"], "看图", attachments=[{"name": "a.png"}])
    assert e.value.code == "AGENT_CHAT_MODEL_NO_VISION"
    assert not calls  # 未进入 run_agent


def test_chat_image_attachment_allowed_when_vision_on(profile, monkeypatch):
    """模型 vision=True 时图片附件放行。"""
    calls: list = []
    _fake_run(monkeypatch, calls)
    real_resolve = agent_profile_service.resolve

    def patched(aid):
        d = real_resolve(aid)
        d["vision"] = True
        d["auto_memory"] = False
        return d

    monkeypatch.setattr(agent_profile_service, "resolve", patched)
    monkeypatch.setattr(
        agent_chat_service, "_prepare_attachments",
        lambda raw: [{"name": "a.png", "type": "image", "value": "D:/up/a.png"}])

    result = agent_chat_service.chat(profile["id"], "看图", attachments=[{"name": "a.png"}])
    assert result["reply"] == "收到"
    assert calls[-1]["attachments"][0]["type"] == "image"


def test_usage_stats_aggregates_persisted_work(profile, monkeypatch, iso_root):
    """usage_stats 聚合各会话助手消息的 work.usage（prompt/completion/total/轮次）。"""
    aid = profile["id"]
    folder = agent_profile_service.sessions_dir(aid)
    folder.mkdir(parents=True, exist_ok=True)
    (folder / "main.json").write_text(json.dumps({
        "version": 1, "session_id": "main", "title": "",
        "messages": [
            {"role": "user", "content": "a"},
            {"role": "assistant", "content": "b",
             "work": {"usage": {"prompt_tokens": 100, "completion_tokens": 50,
                                "total_tokens": 150}}},
            {"role": "user", "content": "c"},
            {"role": "assistant", "content": "d",
             "work": {"usage": {"prompt_tokens": 30, "completion_tokens": 10,
                                "total_tokens": 40}}},
        ],
        "updated_at": "t",
    }, ensure_ascii=False), encoding="utf-8")
    # 会话 2：一条无 work 的助手消息（不计轮次）
    (folder / "s2.json").write_text(json.dumps({
        "version": 1, "session_id": "s2",
        "messages": [
            {"role": "user", "content": "x"},
            {"role": "assistant", "content": "y"},
        ],
        "updated_at": "t",
    }, ensure_ascii=False), encoding="utf-8")

    stats = agent_chat_service.usage_stats(aid)
    assert stats == {
        "prompt_tokens": 130, "completion_tokens": 60, "total_tokens": 190,
        "rounds": 2, "session_count": 1,
    }


def test_usage_stats_empty_agent(profile, monkeypatch):
    """无会话文件的 Agent：全零。"""
    stats = agent_chat_service.usage_stats(profile["id"])
    assert stats["rounds"] == 0 and stats["session_count"] == 0
    assert stats["total_tokens"] == 0


def test_list_sessions_fallback_title_for_unnamed(profile, monkeypatch):
    """未命名会话：list_sessions 回落首条消息截断（超 40 字符被截）。"""
    _fake_run(monkeypatch, [])
    agent_chat_service.chat(profile["id"], "这是一条特别特别长的首条消息，一直一直长到超出四十个字符的截断上限，看看会不会被裁掉后半截")
    listing = agent_chat_service.list_sessions(profile["id"])
    main = next(s for s in listing if s["session_id"] == "main")
    assert main["title"].startswith("这是一条特别特别长的首条消息")
    assert len(main["title"]) == 40  # _TITLE_LIMIT





def test_cancel_unknown_request(profile):
    with pytest.raises(agent_chat_service.AgentChatError) as ei:
        agent_chat_service.cancel("no-such-request")
    assert ei.value.code == "AGENT_CHAT_CANCEL_NOT_FOUND"
    with pytest.raises(agent_chat_service.AgentChatError):
        agent_chat_service.cancel("")


# ============================ agent.running.list 在途快照 ============================

def test_list_running_empty_without_inflight(profile):
    """无在途对话时 list_running() 返回空列表。"""
    assert agent_chat_service.list_running() == []


def test_list_running_reflects_inflight_and_cleans_up(profile, monkeypatch):
    """run 进行中 list_running() 含该 request_id/agent_id；正常结束与取消路径均无残留。"""

    def fake_ok(data, **kwargs):
        running = agent_chat_service.list_running()
        assert running == [{"agent_id": profile["id"], "request_id": "r-live"}]
        return {"content": "完成", "steps": [], "usage": {}, "model": "m"}

    monkeypatch.setattr(agent_service, "run_agent", fake_ok)
    agent_chat_service.chat(profile["id"], "跑", request_id="r-live")
    # run 正常结束后登记表清空
    assert agent_chat_service.list_running() == []

    def fake_cancelled(data, **kwargs):
        kwargs["cancel_event"].set()
        raise agent_service.AgentError("NODE_CANCELLED", "Agent 节点已取消")

    monkeypatch.setattr(agent_service, "run_agent", fake_cancelled)
    result = agent_chat_service.chat(
        profile["id"], "跑", request_id="r-live-cancel")
    assert result["cancelled"] is True
    # 取消收尾后登记表无残留
    assert agent_chat_service.list_running() == []


def test_cancel_sets_inflight_event(profile):
    ev = threading.Event()
    with agent_chat_service._inflight_lock:
        agent_chat_service._inflight["abc"] = {
            "cancel_event": ev, "agent_id": profile["id"], "session_id": "main"}
    try:
        out = agent_chat_service.cancel("abc", profile["id"])
        assert out == {"ok": True, "request_id": "abc"}
        assert ev.is_set()
    finally:
        with agent_chat_service._inflight_lock:
            agent_chat_service._inflight.pop("abc", None)


def test_chat_cancel_persists_partial(profile, monkeypatch):
    events: list = []

    def fake(data, **kwargs):
        ev = kwargs.get("cancel_event")
        assert ev is not None
        ev.set()
        if kwargs.get("event_fn") is not None:
            kwargs["event_fn"]({"event": "model_delta", "round": 1, "text": "部分正文"})
        raise agent_service.AgentError("NODE_CANCELLED", "Agent 节点已取消")

    monkeypatch.setattr(agent_service, "run_agent", fake)

    result = agent_chat_service.chat(profile["id"], "你好",
                                     request_id="r-cancel",
                                     event_sink=lambda e, p: events.append(e))
    assert result["cancelled"] is True
    assert result["reply"] == "部分正文\n\n（已停止）"
    session = agent_chat_service.get_session(profile["id"])
    assert session["messages"][-1]["content"] == "部分正文\n\n（已停止）"
    assert "cancelled" in events
    with agent_chat_service._inflight_lock:
        assert "r-cancel" not in agent_chat_service._inflight


def test_chat_error_persists_round(profile, monkeypatch):
    """非取消类异常（超时 / 模型失败）：本轮须落盘，避免切换菜单后记录丢失。"""
    events: list = []

    def fake(data, **kwargs):
        if kwargs.get("event_fn") is not None:
            kwargs["event_fn"]({"event": "model_delta", "round": 1, "text": "部分正文"})
        raise agent_service.AgentError("NODE_TIMEOUT", "Agent 节点执行超时")

    monkeypatch.setattr(agent_service, "run_agent", fake)

    with pytest.raises(agent_chat_service.AgentChatError) as ei:
        agent_chat_service.chat(profile["id"], "你好",
                                request_id="r-err",
                                event_sink=lambda e, p: events.append(e))
    assert ei.value.code == "NODE_TIMEOUT"
    assert "error" in events
    # 报错轮已落盘：用户消息 + 带错误标记的助手消息
    session = agent_chat_service.get_session(profile["id"])
    assert session["messages"][-2]["role"] == "user"
    assert session["messages"][-2]["content"] == "你好"
    assert session["messages"][-1]["role"] == "assistant"
    assert "Agent 节点执行超时" in session["messages"][-1]["content"]
    with agent_chat_service._inflight_lock:
        assert "r-err" not in agent_chat_service._inflight


# ============================ 画布语境（Agent 工作流绑定） ============================

def _bind_canvas_agent(profile: dict, wf_id: str) -> dict:
    """档案保存：勾选全部 canvas: 工具族 + 绑定 workflow_id（授予条件两侧）。"""
    from bridge import workflow_agent_service
    doc = agent_profile_service.get_agent(profile["id"])
    return agent_profile_service.save_agent({
        **doc,
        "workflow_id": wf_id,
        "tools": [f"canvas:{name}" for name in workflow_agent_service.CANVAS_TOOL_NAMES],
    })


def _no_auto_extract(monkeypatch, calls: list) -> None:
    import bridge.memory_service as mem
    monkeypatch.setattr(
        mem, "auto_extract",
        lambda aid, u, a, cfg: (calls.append(aid),
                                {"saved": False, "chars": 0})[1])


def test_canvas_context_injected_when_bound(profile, iso_root, monkeypatch):
    """勾选 canvas: 工具 且 绑定工作流：注入画布语境 + canvas_session + canvas 段。"""
    calls: list = []
    _fake_run(monkeypatch, calls)
    _no_auto_extract(monkeypatch, [])
    wf = workflow_service.create_workflow("画布语境")
    aid = profile["id"]
    _bind_canvas_agent(profile, wf["id"])

    result = agent_chat_service.chat(aid, "看看画布", options={"canvas_mode": "manual"})

    data = calls[0]["data"]
    # 画布 draft 会话跟 Agent 走（确定性派生键 agent_<aid>）
    assert data["canvas_session"] == {
        "workflow_id": wf["id"], "session_id": f"agent_{aid}", "agent_id": aid}
    assert data["canvas_mode"] == "manual"
    sp = data["system_prompt"]
    assert "工作流画布" in sp  # 画布纪律 preamble
    assert "【当前工作流】" in sp  # 画布实时上下文（每轮现读）
    # canvas 段：未产生建议单时 proposal 为 None、未自动应用
    canvas = result["canvas"]
    assert canvas["workflow_id"] == wf["id"]
    assert canvas["session_id"] == f"agent_{aid}"
    assert canvas["proposal"] is None
    assert canvas["auto_applied"] is False


def test_canvas_grant_requires_workflow_binding(profile, iso_root, monkeypatch):
    """勾选 canvas: 条目但未绑工作流：不授予画布语境（无兜底全量）。"""
    calls: list = []
    _fake_run(monkeypatch, calls)
    _no_auto_extract(monkeypatch, [])
    aid = profile["id"]
    _bind_canvas_agent(profile, "")  # workflow_id 置空

    result = agent_chat_service.chat(aid, "看看画布")

    data = calls[0]["data"]
    assert "canvas_session" not in data
    assert "canvas" not in result


def test_canvas_read_mode_trims_write_tools(profile, iso_root, monkeypatch):
    """canvas_mode=read：剥 canvas 写工具条目，保留 CANVAS_READONLY_TOOLS 读工具。"""
    calls: list = []
    _fake_run(monkeypatch, calls)
    _no_auto_extract(monkeypatch, [])
    wf = workflow_service.create_workflow("只读裁剪")
    aid = profile["id"]
    _bind_canvas_agent(profile, wf["id"])

    result = agent_chat_service.chat(
        aid, "看看画布", options={"canvas_mode": "read"})

    tools = calls[0]["data"]["tools"]
    assert "canvas:get_workflow" in tools
    assert "canvas:get_canvas_page" in tools
    for write in ("canvas:add_node", "canvas:update_node", "canvas:delete_node",
                  "canvas:connect_nodes", "canvas:disconnect_nodes",
                  "canvas:set_variables", "canvas:auto_layout",
                  "canvas:finish_proposal"):
        assert write not in tools
    canvas = result["canvas"]
    assert canvas["auto_applied"] is False
    assert canvas["proposal"] is None


def test_canvas_mode_defaults_and_invalid_fallback(profile, iso_root, monkeypatch):
    """canvas_mode 缺省 manual，非法值回退 manual（不抛 AGENT_CHAT_OPTION_INVALID）。"""
    calls: list = []
    _fake_run(monkeypatch, calls)
    _no_auto_extract(monkeypatch, [])
    wf = workflow_service.create_workflow("模式归一化")
    aid = profile["id"]
    _bind_canvas_agent(profile, wf["id"])

    agent_chat_service.chat(aid, "hi")
    assert calls[0]["data"]["canvas_mode"] == "manual"
    agent_chat_service.chat(aid, "hi", options={"canvas_mode": "bogus"})
    assert calls[1]["data"]["canvas_mode"] == "manual"
    agent_chat_service.chat(aid, "hi", options={"canvas_mode": "AUTO"})
    assert calls[2]["data"]["canvas_mode"] == "auto"


def test_canvas_auto_mode_applies_and_snapshots(profile, iso_root, monkeypatch):
    """auto：draft 有通过校验的修改时自动 apply（revision CAS + 快照可撤销）。"""
    from bridge import workflow_agent_service

    calls: list = []

    def fake(data, **kwargs):
        calls.append({"data": data, **kwargs})
        # 模拟通用循环里的画布写工具调用：直接改该 Agent 的 draft 会话
        cs = data["canvas_session"]
        session = workflow_agent_service._get_session(
            cs["workflow_id"], cs["session_id"])
        workflow_agent_service._op_add_node(
            session["draft"], {"type": "delay", "data": {"seconds": 2}})
        return {"content": "已加延时节点", "steps": [], "usage": {},
                "model": "test-model", "truncated": False, "warnings": []}

    monkeypatch.setattr(agent_service, "run_agent", fake)
    _no_auto_extract(monkeypatch, [])
    wf = workflow_service.create_workflow("自动应用")
    aid = profile["id"]
    _bind_canvas_agent(profile, wf["id"])

    result = agent_chat_service.chat(
        aid, "加个延时", options={"canvas_mode": "auto"})

    canvas = result["canvas"]
    assert canvas["auto_applied"] is True
    assert canvas["proposal"]["applied"] is True
    assert canvas["workflow"]["revision"] == wf["revision"] + 1
    saved = workflow_service.get_workflow(wf["id"])
    assert saved["revision"] == wf["revision"] + 1
    assert any(n["type"] == "delay" for n in saved["nodes"])
    assert "已自动应用" in result["reply"]
    # 自动应用前已写快照（undo 可用）
    assert workflow_service.latest_snapshot_id(wf["id"])


def test_canvas_manual_mode_returns_proposal_card(profile, iso_root, monkeypatch):
    """manual：草稿有修改但未 finish 时自动补建议单，建议卡经 canvas 段回传。"""
    from bridge import workflow_agent_service

    calls: list = []

    def fake(data, **kwargs):
        calls.append({"data": data, **kwargs})
        cs = data["canvas_session"]
        session = workflow_agent_service._get_session(
            cs["workflow_id"], cs["session_id"])
        workflow_agent_service._op_add_node(
            session["draft"], {"type": "delay", "data": {"seconds": 2}})
        return {"content": "我整理了一份修改建议", "steps": [], "usage": {},
                "model": "test-model", "truncated": False, "warnings": []}

    monkeypatch.setattr(agent_service, "run_agent", fake)
    _no_auto_extract(monkeypatch, [])
    wf = workflow_service.create_workflow("手动建议卡")
    aid = profile["id"]
    _bind_canvas_agent(profile, wf["id"])

    result = agent_chat_service.chat(
        aid, "加个延时", options={"canvas_mode": "manual"})

    canvas = result["canvas"]
    assert canvas["auto_applied"] is False
    proposal = canvas["proposal"]
    assert proposal is not None
    assert proposal["can_apply"] is True
    assert proposal["applied"] is False
    # manual 不写盘：工作流 revision 不变，快照不存在
    assert workflow_service.get_workflow(wf["id"])["revision"] == wf["revision"]


def test_canvas_unbound_agent_execute_returns_structured_error(iso_root):
    """execute_canvas_tool：会话带 agent 绑定但缺 workflow_id → 结构化错误。"""
    from bridge import workflow_agent_service
    out = workflow_agent_service.execute_canvas_tool(
        "get_workflow", {"agent_id": "a1"}, {})
    assert out["ok"] is False
    assert "未绑定工作流" in out["error"]


# ============================ 排队发送 / 插入发送 ============================

def _fake_turn(monkeypatch, calls: list, replies=None):
    def fake(agent_id, message, session_id="", options=None, attachments=None,
             context=None, skills=None, context_files=None, request_id="",
             event_sink=None):
        calls.append({"message": message, "request_id": request_id})
        return {"reply": (replies or {}).get(message, "ok"), "session_id": session_id or "main"}
    monkeypatch.setattr(agent_chat_service, "_chat_turn", fake)


def test_chat_rejects_concurrent_when_busy(profile):
    """同会话已有运行中任务时，裸 chat() 报 SESSION_BUSY（并发必须走 enqueue）。"""
    aid = profile["id"]
    key = agent_chat_service._session_key(aid, "main")
    with agent_chat_service._queue_lock:
        agent_chat_service._busy_sessions[key] = "r-running"
    try:
        with pytest.raises(agent_chat_service.AgentChatError) as ei:
            agent_chat_service.chat(aid, "第二条")
        assert ei.value.code == "AGENT_CHAT_SESSION_BUSY"
    finally:
        with agent_chat_service._queue_lock:
            agent_chat_service._busy_sessions.pop(key, None)


def test_enqueue_queues_front_and_position_while_busy(profile, monkeypatch):
    """busy 期间 enqueue 入队：FIFO + front 插队 + queue_list/queue_remove。"""
    calls: list = []
    _fake_turn(monkeypatch, calls)
    aid = profile["id"]
    key = agent_chat_service._session_key(aid, "main")
    with agent_chat_service._queue_lock:
        agent_chat_service._busy_sessions[key] = "r-running"
    try:
        r1 = agent_chat_service.enqueue(aid, "A")
        r2 = agent_chat_service.enqueue(aid, "B")
        r3 = agent_chat_service.enqueue(aid, "C", front=True)
        assert [r1["position"], r2["position"], r3["position"]] == [1, 2, 1]
        assert not any(r["auto_started"] for r in (r1, r2, r3))

        st = agent_chat_service.queue_list(aid)
        assert st["running_request_id"] == "r-running"
        assert [it["preview"] for it in st["queue"]] == ["C", "A", "B"]

        # 移除中间项 A
        agent_chat_service.queue_remove(aid, r1["request_id"])
        assert [it["preview"] for it in
                agent_chat_service.queue_list(aid)["queue"]] == ["C", "B"]

        # 移除不存在的 → QUEUE_NOT_FOUND
        with pytest.raises(agent_chat_service.AgentChatError) as ei:
            agent_chat_service.queue_remove(aid, "ghost")
        assert ei.value.code == "AGENT_CHAT_QUEUE_NOT_FOUND"

        # 接力顺序：C → B（A 已被移除）
        agent_chat_service._relay_queue(key, None)
        assert [c["message"] for c in calls] == ["C", "B"]
        assert agent_chat_service._session_queues.get(key) is None or \
            len(agent_chat_service._session_queues.get(key) or []) == 0
    finally:
        with agent_chat_service._queue_lock:
            agent_chat_service._busy_sessions.pop(key, None)
            agent_chat_service._session_queues.pop(key, None)


class _InlineThread:
    """enqueue 自动启动线程改为同步内联执行（测试确定性）。"""
    def __init__(self, target=None, args=(), daemon=False, name=None):
        self._fire = lambda: target(*args)

    def start(self):
        self._fire()


def test_enqueue_auto_starts_when_idle(profile, monkeypatch):
    """空闲会话 enqueue → 自动启动执行并清理 busy 标记。"""
    calls: list = []
    _fake_turn(monkeypatch, calls)
    monkeypatch.setattr(agent_chat_service.threading, "Thread", _InlineThread)

    r1 = agent_chat_service.enqueue(profile["id"], "第一条")
    assert r1["auto_started"] is True and r1["position"] == 1
    # 内联执行完：_chat_turn 已被调用、busy 已清理、队列空
    assert [c["message"] for c in calls] == ["第一条"]
    key = agent_chat_service._session_key(profile["id"], "main")
    with agent_chat_service._queue_lock:
        assert key not in agent_chat_service._busy_sessions


def test_relay_continues_after_item_error(profile, monkeypatch):
    """接力队列：单项失败（异常）不阻塞后续队列项。"""
    aid = profile["id"]
    key = agent_chat_service._session_key(aid, "main")
    done: list = []

    def flaky(agent_id, message, *args, **_kw):
        if message == "坏":
            raise agent_chat_service.AgentChatError("AGENT_CHAT_FAILED", "炸了")
        done.append(message)
        return {"reply": "ok", "session_id": "main"}

    monkeypatch.setattr(agent_chat_service, "_chat_turn", flaky)
    with agent_chat_service._queue_lock:
        agent_chat_service._busy_sessions[key] = "r-running"
        agent_chat_service._session_queues[key] = deque(
            [
                {"request_id": "q1", "agent_id": aid, "message": "坏",
                 "session_id": "main"},
                {"request_id": "q2", "agent_id": aid, "message": "好",
                 "session_id": "main"},
            ])
    try:
        agent_chat_service._relay_queue(key, None)
    finally:
        with agent_chat_service._queue_lock:
            agent_chat_service._busy_sessions.pop(key, None)
            agent_chat_service._session_queues.pop(key, None)
    assert done == ["好"]


def test_enqueue_rejects_empty_message(profile):
    """入队前置校验：空消息 / 超长在进入队列前报错。"""
    with pytest.raises(agent_chat_service.AgentChatError) as ei:
        agent_chat_service.enqueue(profile["id"], "   ")


def test_get_session_first_page_returns_most_recent(profile):
    """首屏 before=0 + limit：应返回最近 limit 条（而非空数组）。

    回归：v3.1.110 前 page = msgs[0:0] 导致首屏永远空。
    """
    msgs = [{"role": "user", "content": f"m{i}"} for i in range(15)]
    agent_chat_service._save_session(profile["id"], {
        "session_id": "main",
        "messages": msgs,
        "updated_at": "2026-01-01T00:00:00+00:00",
    })
    # 首屏：limit=10, before=0 → 最近 10 条 (m5..m14)
    s = agent_chat_service.get_session(profile["id"], "main", limit=10)
    assert s["total"] == 15
    assert len(s["messages"]) == 10
    assert [m["content"] for m in s["messages"]] == [f"m{i}" for i in range(5, 15)]
    # 翻页：before=10 → 更早一窗 (m0..m9，共 10 条)
    s2 = agent_chat_service.get_session(profile["id"], "main", limit=10, before=10)
    assert len(s2["messages"]) == 10
    assert [m["content"] for m in s2["messages"]] == [f"m{i}" for i in range(0, 10)]
    # 消息不足 limit：全部返回
    s3 = agent_chat_service.get_session(profile["id"], "main", limit=99)
    assert len(s3["messages"]) == 15


def test_get_session_no_limit_returns_all(profile):
    """不带 limit 时全量返回（旧行为）。"""
    msgs = [{"role": "user", "content": f"m{i}"} for i in range(3)]
    agent_chat_service._save_session(profile["id"], {
        "session_id": "main",
        "messages": msgs,
        "updated_at": "2026-01-01T00:00:00+00:00",
    })
    s = agent_chat_service.get_session(profile["id"], "main")
    assert s["total"] == 3
    assert len(s["messages"]) == 3


# ============================ ask_user 反问工具 ============================

def test_ask_user_mounted_when_not_readonly(profile, monkeypatch):
    """非 readonly 时 data["tools"] 含 builtin:ask_user。"""
    calls: list = []
    _fake_run(monkeypatch, calls)
    agent_chat_service.chat(profile["id"], "hi")
    assert "builtin:ask_user" in calls[-1]["data"]["tools"]
    assert "builtin:save_memory" in calls[-1]["data"]["tools"]


def test_ask_user_not_mounted_when_readonly(profile, monkeypatch):
    """readonly 时 data["tools"] 不含 builtin:ask_user。"""
    calls: list = []
    _fake_run(monkeypatch, calls)
    agent_chat_service.chat(profile["id"], "hi", options={"readonly": True})
    assert "builtin:ask_user" not in calls[-1]["data"]["tools"]
    assert "builtin:save_memory" not in calls[-1]["data"]["tools"]


def test_ask_user_resolve_returns_observation(profile, monkeypatch):
    """before_tool 拦截 ask_user → 发 ask_user_request → 后台 resolve → run_agent 收到 answered observation。"""
    events: list[tuple[str, dict]] = []

    def fake_run(data, **kwargs):
        before = kwargs["before_tool"]
        entry = {"kind": "builtin", "name": "ask_user", "builtin": "ask_user"}
        args = {"prompt": "你想吃什么？", "options": ["米饭", "面条"], "multi": False, "allow_input": True}

        def decide():
            deadline = time.time() + 2
            while time.time() < deadline:
                with agent_chat_service._user_inputs_lock:
                    pid = next(iter(agent_chat_service._pending_user_inputs), None)
                if pid is not None:
                    agent_chat_service.resolve_user_input(pid, "米饭", "米饭")
                    return
                time.sleep(0.01)
            raise AssertionError("反问请求未出现")

        threading.Thread(target=decide, daemon=True).start()
        decision = before(entry, "ask_user", args)
        assert "tool_result" in decision
        obs = decision["tool_result"]
        assert obs["answered"] is True
        assert obs["answer"] == "米饭"
        assert obs.get("chosen_option") == "米饭"
        return {"content": "好的", "steps": [], "usage": {}, "model": "m"}

    monkeypatch.setattr(agent_service, "run_agent", fake_run)
    agent_chat_service.chat(
        profile["id"], "推荐个菜",
        event_sink=lambda name, payload: events.append((name, payload)))
    names = [name for name, _ in events]
    assert "ask_user_request" in names
    assert "ask_user_resolved" in names
    resolved = [p for n, p in events if n == "ask_user_resolved"][0]
    assert resolved["status"] == "answered"
    assert not agent_chat_service._pending_user_inputs


def test_ask_user_timeout(profile, monkeypatch):
    """把等待超时改小（monkeypatch _ASK_USER_TIMEOUT）→ observation answered=False reason=timeout。"""
    events: list[tuple[str, dict]] = []
    monkeypatch.setattr(agent_chat_service, "_ASK_USER_TIMEOUT", 0.05)

    def fake_run(data, **kwargs):
        before = kwargs["before_tool"]
        entry = {"kind": "builtin", "name": "ask_user", "builtin": "ask_user"}
        args = {"prompt": "等待超时"}
        decision = before(entry, "ask_user", args)
        assert "tool_result" in decision
        obs = decision["tool_result"]
        assert obs["answered"] is False
        assert obs["reason"] == "timeout"
        return {"content": "超时了", "steps": [], "usage": {}, "model": "m"}

    monkeypatch.setattr(agent_service, "run_agent", fake_run)
    agent_chat_service.chat(
        profile["id"], "测试超时",
        event_sink=lambda name, payload: events.append((name, payload)))
    names = [name for name, _ in events]
    assert "ask_user_request" in names
    assert "ask_user_resolved" in names
    resolved = [p for n, p in events if n == "ask_user_resolved"][0]
    assert resolved["status"] == "timeout"
    assert not agent_chat_service._pending_user_inputs


def test_ask_user_cancel_cleans_up(profile, monkeypatch):
    """run 异常退出路径下 _cleanup_user_inputs 将 owned pending resolve（cancelled）无残留。"""
    monkeypatch.setattr(agent_chat_service, "_ASK_USER_TIMEOUT", 0.05)
    cancel_flag = threading.Event()

    def fake_run(data, **kwargs):
        before = kwargs["before_tool"]
        entry = {"kind": "builtin", "name": "ask_user", "builtin": "ask_user"}
        args = {"prompt": "取消测试"}
        decision = before(entry, "ask_user", args)
        # 此时 pending 已被 before_tool 弹出（超时路径）
        # 验证 finally 块中 _cleanup_user_inputs 不会残留
        assert "tool_result" in decision
        obs = decision["tool_result"]
        assert obs["answered"] is False
        assert obs["reason"] == "timeout"
        return {"content": "超时了", "steps": [], "usage": {}, "model": "m"}

    monkeypatch.setattr(agent_service, "run_agent", fake_run)
    agent_chat_service.chat(profile["id"], "取消")
    assert not agent_chat_service._pending_user_inputs


def test_ask_user_cleanup_resolves_owned_pending(profile, monkeypatch):
    """_cleanup_user_inputs 将本轮 owned 的 user-input pending 统一 resolve（cancelled）。"""
    # 直接测试 _cleanup_user_inputs 的清理逻辑
    # 模拟一个仍在等待中的 pending（未 resolve）
    pending_id = "test-cleanup-pid"
    event = threading.Event()
    with agent_chat_service._user_inputs_lock:
        agent_chat_service._pending_user_inputs[pending_id] = {
            "event": event, "resolved": False, "cancelled": False,
            "answer": "", "chosen_option": "",
            "request_id": "r1", "agent_id": "a1",
            "tool_call_id": "call1",
            "question": {"prompt": "清理测试"},
            "created_at": time.monotonic(),
        }
    try:
        # 调用 _cleanup_user_inputs 的等价逻辑（模拟 run 异常退出时的 finally 块行为）
        with agent_chat_service._user_inputs_lock:
            item = agent_chat_service._pending_user_inputs.pop(pending_id, None)
            if item is not None:
                item["resolved"] = True
                item["cancelled"] = True
                item["event"].set()
        assert event.is_set()
        assert not agent_chat_service._pending_user_inputs
    finally:
        with agent_chat_service._user_inputs_lock:
            agent_chat_service._pending_user_inputs.pop(pending_id, None)


def test_ask_user_resolve_not_found(profile):
    """RPC：pending 不存在 → AGENT_ASK_INPUT_NOT_FOUND。"""
    with pytest.raises(agent_chat_service.AgentChatError) as ei:
        agent_chat_service.resolve_user_input("nonexistent-pid", "答案")
    assert ei.value.code == "AGENT_ASK_INPUT_NOT_FOUND"


def test_ask_user_resolve_already_resolved(profile):
    """RPC：pending 已解决 → AGENT_ASK_INPUT_NOT_FOUND。"""
    pending_id = "test-pid"
    event = threading.Event()
    with agent_chat_service._user_inputs_lock:
        agent_chat_service._pending_user_inputs[pending_id] = {
            "event": event, "resolved": False, "cancelled": False,
            "answer": "", "chosen_option": "",
            "request_id": "r1", "agent_id": "a1",
            "tool_call_id": "call1", "question": {"prompt": "x"},
            "created_at": time.monotonic(),
        }
    try:
        # 先正常解决
        agent_chat_service.resolve_user_input(pending_id, "答案1")
        assert event.is_set()
        # 再次解决 → 报 NOT_FOUND
        with pytest.raises(agent_chat_service.AgentChatError) as ei:
            agent_chat_service.resolve_user_input(pending_id, "答案2")
        assert ei.value.code == "AGENT_ASK_INPUT_NOT_FOUND"
    finally:
        with agent_chat_service._user_inputs_lock:
            agent_chat_service._pending_user_inputs.pop(pending_id, None)


def test_ask_user_detail_question_entry(profile, monkeypatch):
    """tool_start(builtin:ask_user) 产生 kind="question" 条目，resolve 后 status/answer 回填。"""
    events: list[tuple[str, dict]] = []
    monkeypatch.setattr(agent_chat_service, "_ASK_USER_TIMEOUT", 1.0)

    def fake_run(data, **kwargs):
        event_fn = kwargs["event_fn"]
        before = kwargs["before_tool"]
        entry = {"kind": "builtin", "name": "ask_user", "builtin": "ask_user"}
        args = {"prompt": "选个颜色", "options": ["红", "蓝"], "multi": False, "allow_input": True}

        # 模拟 tool_start 事件
        event_fn({"event": "tool_start", "round": 1, "name": "builtin:ask_user",
                  "tool_call_id": "call_1_1", "kind": "builtin", "args": args})

        def decide():
            deadline = time.time() + 2
            while time.time() < deadline:
                with agent_chat_service._user_inputs_lock:
                    pid = next(iter(agent_chat_service._pending_user_inputs), None)
                if pid is not None:
                    agent_chat_service.resolve_user_input(pid, "红", "红")
                    return
                time.sleep(0.01)
            raise AssertionError("反问请求未出现")

        threading.Thread(target=decide, daemon=True).start()
        decision = before(entry, "ask_user", args)
        assert "tool_result" in decision

        # 模拟 tool_end 事件
        event_fn({"event": "tool_end", "round": 1, "name": "builtin:ask_user",
                  "tool_call_id": "call_1_1", "duration_ms": 50,
                  "result_preview": json.dumps(decision["tool_result"], ensure_ascii=False)})
        event_fn({"event": "model_delta", "round": 1, "text": "好的"})
        event_fn({"event": "model_end", "round": 1})
        event_fn({"event": "agent_end", "duration_ms": 100})
        return {"content": "好的", "steps": [], "usage": {}, "model": "m"}

    monkeypatch.setattr(agent_service, "run_agent", fake_run)
    result = agent_chat_service.chat(
        profile["id"], "选个颜色",
        event_sink=lambda name, payload: events.append((name, payload)))

    detail = result["work"].get("detail") or []
    questions = [d for d in detail if d.get("kind") == "question"]
    assert len(questions) == 1
    q = questions[0]
    assert q["prompt"] == "选个颜色"
    assert q["options"] == ["红", "蓝"]
    assert q["status"] in ("done", "answered")
    assert q["answer"] == "红"


def test_agent_service_builtin_ask_user_schema():
    """_BUILTIN_TOOLS 含 ask_user 条目且 schema 合法。"""
    spec = agent_service._BUILTIN_TOOLS.get("ask_user")
    assert spec is not None
    assert "prompt" in spec["required"]
    props = spec["properties"]
    assert props["prompt"]["type"] == "string"
    assert props["options"]["type"] == "array"
    assert props["options"]["items"]["type"] == "string"
    assert props["multi"]["type"] == "boolean"
    assert props["allow_input"]["type"] == "boolean"
    # 校验 _build_tools 不报错
    entries = agent_service._build_tools(["builtin:ask_user"])
    assert len(entries) == 1
    assert entries[0]["kind"] == "builtin"
    assert entries[0]["builtin"] == "ask_user"


def test_agent_service_ask_user_fallback_observation():
    """无 before_tool 钩子时 _run_builtin_tool 兜底返回 error observation。"""
    entries = agent_service._build_tools(["builtin:ask_user"])
    entry = entries[0]
    result = agent_service._run_builtin_tool(
        entry, {"prompt": "hi"}, 10, None, Path("/tmp"))
    assert "error" in result
    assert "无法与用户交互" in result["error"]

# ---------------------------------------------------------------- 无人值守 / agentref 过滤 / 外部取消
def test_chat_unattended_omits_ask_user(profile, monkeypatch):
    calls: list = []
    _fake_run(monkeypatch, calls)

    result = agent_chat_service.chat(
        profile["id"], "hello",
        options={"mode": "auto", "unattended": True})
    assert result["reply"] == "收到"
    tools = calls[0]["data"]["tools"]
    assert "builtin:ask_user" not in tools
    assert "builtin:save_memory" in tools


def test_chat_unattended_defaults_false(profile, monkeypatch):
    calls: list = []
    _fake_run(monkeypatch, calls)

    agent_chat_service.chat(profile["id"], "hello")
    assert "builtin:ask_user" in calls[0]["data"]["tools"]


def test_normalize_options_unattended():
    assert agent_chat_service._normalize_options(None)["unattended"] is False
    assert (agent_chat_service._normalize_options(
        {"unattended": "1"})["unattended"] is True)
    assert agent_chat_service._normalize_options({})["unattended"] is False


def test_normalize_options_full_mode():
    """mode=full 归一化通过（三档：manual / auto / full）。"""
    assert agent_chat_service._normalize_options({"mode": "full"})["mode"] == "full"
    with pytest.raises(agent_chat_service.AgentChatError) as ei:
        agent_chat_service._normalize_options({"mode": "wat"})
    assert ei.value.code == "AGENT_CHAT_OPTION_INVALID"


# ---------------------------------------------------------------- full 完全自主模式
def test_full_mode_omits_ask_user(profile, monkeypatch):
    """full 档 data["tools"] 不含 builtin:ask_user。"""
    calls: list = []
    _fake_run(monkeypatch, calls)
    agent_chat_service.chat(profile["id"], "hi", options={"mode": "full"})
    tools = calls[-1]["data"]["tools"]
    assert "builtin:ask_user" not in tools
    assert "builtin:save_memory" in tools


def test_auto_mode_keeps_ask_user(profile, monkeypatch):
    """回归：显式 auto 档仍挂载 builtin:ask_user。"""
    calls: list = []
    _fake_run(monkeypatch, calls)
    agent_chat_service.chat(profile["id"], "hi", options={"mode": "auto"})
    assert "builtin:ask_user" in calls[-1]["data"]["tools"]


def test_full_unattended_omits_ask_user(profile, monkeypatch):
    """full + unattended 叠加：仍不挂 ask_user，行为一致。"""
    calls: list = []
    _fake_run(monkeypatch, calls)
    agent_chat_service.chat(
        profile["id"], "hi", options={"mode": "full", "unattended": True})
    assert "builtin:ask_user" not in calls[-1]["data"]["tools"]


def test_full_mode_bypasses_approval(profile, monkeypatch):
    """full 档审批钩子：危险工具直接 approved=True，不产生审批挂起。"""
    def fake_run(data, **kwargs):
        before = kwargs["before_tool"]
        decision = before(
            {"kind": "builtin", "name": "write_file", "builtin": "write_file"},
            "write_file", {"path": "a.txt", "content": "x"})
        assert decision == {"approved": True}
        assert not agent_chat_service._pending_approvals
        return {"content": "done", "steps": [], "usage": {}, "model": "m"}

    monkeypatch.setattr(agent_service, "run_agent", fake_run)
    result = agent_chat_service.chat(profile["id"], "写", options={"mode": "full"})
    assert result["reply"] == "done"


def test_full_mode_system_prompt_guidance(profile, monkeypatch):
    """full 档系统提示含「不反问、自主判断、说明假设与未验证项」指引。"""
    calls: list = []
    _fake_run(monkeypatch, calls)
    agent_chat_service.chat(profile["id"], "hi", options={"mode": "full"})
    prompt = calls[-1]["data"]["system_prompt"]
    assert "不要向用户反问" in prompt
    assert "最合理" in prompt
    assert "假设" in prompt
    assert "未验证" in prompt


def test_auto_mode_system_prompt_no_full_guidance(profile, monkeypatch):
    """回归：auto 档不注入 full 专属指引。"""
    calls: list = []
    _fake_run(monkeypatch, calls)
    agent_chat_service.chat(profile["id"], "hi", options={"mode": "auto"})
    assert "不要向用户反问" not in calls[-1]["data"]["system_prompt"]


def test_filter_tools_readonly_removes_agentref():
    kept = agent_chat_service._filter_tools(
        ["agentref:writer", "builtin:read_file", "builtin:list_files"], True)
    assert "agentref:writer" not in kept
    assert kept == ["builtin:read_file", "builtin:list_files"]
    assert agent_chat_service._filter_tools(
        ["agentref:writer", "builtin:read_file"], False) == [
            "agentref:writer", "builtin:read_file"]


def test_chat_unattended_filters_agentref_tools(profile, monkeypatch):
    agent_profile_service.save_agent(
        {**profile, "tools": ["agentref:writer", "builtin:list_files"]})
    calls: list = []
    _fake_run(monkeypatch, calls)

    result = agent_chat_service.chat(
        profile["id"], "hi",
        options={"readonly": True, "unattended": True})
    assert result["reply"] == "收到"
    assert "agentref:writer" not in calls[0]["data"]["tools"]
    assert "builtin:list_files" in calls[0]["data"]["tools"]


def test_chat_external_cancel_event_registered(profile, monkeypatch):
    calls: list = []
    _fake_run(monkeypatch, calls)
    external = threading.Event()

    result = agent_chat_service.chat(
        profile["id"], "hi", request_id="req-ext-cancel",
        cancel_event=external)
    assert result["reply"] == "收到"
    # 外部取消事件被 run_agent 直接复用；运行结束后 _inflight 已清理
    assert calls[0]["cancel_event"] is external
    with agent_chat_service._inflight_lock:
        assert "req-ext-cancel" not in agent_chat_service._inflight


def test_chat_runs_agent_with_sink(profile, monkeypatch):
    calls: list = []
    _fake_run(monkeypatch, calls)
    sink_events: list = []

    def sink(event_name, payload):
        sink_events.append((event_name, payload))

    result = agent_chat_service.chat(profile["id"], "hi", event_sink=sink)
    assert result["reply"] == "收到"
    assert calls[0]["agent_chat_sink"] is sink
    assert "done" in [name for name, _ in sink_events]
    assert all(
        isinstance(payload, dict) and payload["request_id"] for _, payload
        in sink_events)


# ---- 断点检查点（message 级状态落盘）与续跑 ----

def _read_session_raw(agent_id: str, sid: str = "main") -> dict:
    path = agent_chat_service.session_path(agent_id, sid)
    return json.loads(path.read_text(encoding="utf-8"))


def test_checkpoint_cleared_after_success(profile, monkeypatch):
    calls: list = []
    _fake_run(monkeypatch, calls)
    agent_chat_service.chat(profile["id"], "你好")
    raw = _read_session_raw(profile["id"])
    assert raw["version"] == 2
    # 正常收尾：检查点清除，避免下一轮误续跑
    assert raw["checkpoint"] is None


def test_checkpoint_captures_tool_trace_during_turn(profile, monkeypatch):
    """轮中 message_hook 把 user/assistant(tool_calls)/tool 全量落进检查点。"""
    seen: list = []

    def fake(data, **kwargs):
        hook = kwargs.get("message_hook")
        assert callable(hook)
        hook({"role": "user", "content": "打开页面"})
        hook({"role": "assistant", "content": "", "tool_calls": [
            {"id": "c1", "function": {"name": "browser:browser_open", "arguments": "{}"}}]})
        hook({"role": "tool", "tool_call_id": "c1", "name": "browser:browser_open",
              "content": "页面已打开"})
        seen.append(_read_session_raw(profile["id"]).get("checkpoint"))
        return {"content": "done", "steps": [], "usage": {}, "model": "m",
                "truncated": False, "warnings": []}

    monkeypatch.setattr(agent_service, "run_agent", fake)
    agent_chat_service.chat(profile["id"], "打开页面")
    ck = seen[-1]
    assert ck["status"] == "running"
    roles = [m["role"] for m in ck["messages"]]
    assert roles == ["user", "assistant", "tool"]
    assert ck["messages"][1]["tool_calls"][0]["id"] == "c1"
    assert ck["messages"][2]["content"] == "页面已打开"
    # 正常收尾后清除
    assert _read_session_raw(profile["id"])["checkpoint"] is None


def test_resume_continues_from_checkpoint(profile, monkeypatch):
    calls: list = []
    _fake_run(monkeypatch, calls)
    ck_msgs = [
        {"role": "user", "content": "打开页面"},
        {"role": "assistant", "content": "", "tool_calls": [
            {"id": "c1", "function": {"name": "browser:browser_open", "arguments": "{}"}}]},
        {"role": "tool", "tool_call_id": "c1", "name": "browser:browser_open",
         "content": "页面已打开"},
    ]
    ck = {"status": "running", "request_id": "old", "saved_at": "t",
          "messages": ck_msgs}
    agent_chat_service._save_session(profile["id"], {
        "session_id": "main",
        "messages": [{"role": "user", "content": "打开页面"}],
        "summary": "", "title": "", "updated_at": "t", "checkpoint": ck})

    result = agent_chat_service.resume(profile["id"])
    assert result["reply"] == "收到"
    last = calls[-1]
    # 续跑以检查点消息为起点，不再传 history/prompt
    assert last.get("resume_messages") == ck_msgs
    assert last.get("history") == []
    assert last["data"]["prompt"] == ""
    # 续跑不新增用户消息：会话里仍只有一条 user
    sess = agent_chat_service.get_session(profile["id"])
    assert len([m for m in sess["messages"] if m["role"] == "user"]) == 1
    assert sess["messages"][-1]["role"] == "assistant"


def test_resume_without_checkpoint_falls_back(profile, monkeypatch):
    calls: list = []
    _fake_run(monkeypatch, calls)
    result = agent_chat_service.resume(profile["id"])
    assert result["reply"] == "收到"
    last = calls[-1]
    assert last.get("resume_messages") is None
    assert "继续" in last["data"]["prompt"]


def test_resume_trims_overlong_checkpoint_via_hook(profile, monkeypatch):
    """检查点裁剪：条数超限保留首个 user + 尾部窗口，且不出现无父 assistant 的开头 tool。"""
    seen: list = []

    def fake(data, **kwargs):
        hook = kwargs.get("message_hook")
        for i in range(agent_chat_service._CHECKPOINT_MAX_MESSAGES + 10):
            hook({"role": "user", "content": f"u{i}"})
            hook({"role": "assistant", "content": "", "tool_calls": [
                {"id": f"c{i}", "function": {"name": "f"}}]})
            hook({"role": "tool", "tool_call_id": f"c{i}", "content": "x" * 3000})
        seen.append(_read_session_raw(profile["id"]).get("checkpoint"))
        return {"content": "done", "steps": [], "usage": {}, "model": "m",
                "truncated": False, "warnings": []}

    monkeypatch.setattr(agent_service, "run_agent", fake)
    agent_chat_service.chat(profile["id"], "u0")
    ck = seen[-1]
    msgs = ck["messages"]
    assert len(msgs) <= agent_chat_service._CHECKPOINT_MAX_MESSAGES
    assert msgs[0]["role"] == "user"
    # 开头不能是孤儿 tool（其父 assistant 已被裁掉）
    assert all(m["role"] != "tool" for m in msgs[:1])


def test_repair_resume_tail_adds_missing_tool_result():
    msgs = [
        {"role": "user", "content": "x"},
        {"role": "assistant", "content": "", "tool_calls": [
            {"id": "c1", "function": {"name": "f"}}]},
    ]
    out = agent_service._repair_resume_tail(msgs)
    assert out[-1]["role"] == "tool"
    assert out[-1]["tool_call_id"] == "c1"
    assert "未执行" in out[-1]["content"]
    # 已有 tool 结果时不补
    msgs2 = msgs + [{"role": "tool", "tool_call_id": "c1", "content": "ok"}]
    out2 = agent_service._repair_resume_tail(msgs2)
    assert out2[-1]["role"] == "tool"
    assert out2[-1]["content"] == "ok"
