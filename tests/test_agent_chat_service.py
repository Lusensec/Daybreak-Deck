"""tests/test_agent_chat_service.py：全局 Agent 持久会话回归。

覆盖：
  - 基本对话：保存 user/assistant 文本，第二轮把历史传给 run_agent
  - 只读开关：过滤命令/写文件/浏览器写操作
  - 附件：合法上传文件通过，越界路径/超量被拒绝
  - 调试上下文：自动使用 debug 会话，系统提示词包含节点任务提示词
  - 会话重置与选项校验
"""
from __future__ import annotations

import json
import sys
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


def test_chat_rejects_empty_message(profile):
    with pytest.raises(agent_chat_service.AgentChatError) as ei:
        agent_chat_service.chat(profile["id"], "   ")
    assert ei.value.code == "AGENT_CHAT_MESSAGE_EMPTY"


def test_chat_rejects_bad_effort(profile):
    with pytest.raises(agent_chat_service.AgentChatError) as ei:
        agent_chat_service.chat(profile["id"], "hi", options={"reasoning_effort": "huge"})
    assert ei.value.code == "AGENT_CHAT_OPTION_INVALID"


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


def test_debug_context_uses_separate_session(profile, monkeypatch, iso_root):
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

    result = agent_chat_service.chat(
        profile["id"], "帮我调试", context={"workflow_id": "wf1", "node_id": "n1"})

    assert result["session_id"] == "debug-wf1-n1"
    system_prompt = calls[-1]["data"]["system_prompt"]
    assert "客服流程" in system_prompt
    assert "回答用户问题" in system_prompt

    main_session = agent_chat_service.get_session(profile["id"])
    assert main_session["messages"] == []
    debug_session = agent_chat_service.get_session(profile["id"], "debug-wf1-n1")
    assert len(debug_session["messages"]) == 2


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
