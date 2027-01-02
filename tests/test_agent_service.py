"""tests/test_agent_service.py：Agent 节点多轮工具调用。

覆盖：
  - 无工具时单轮返回 content
  - 模型先返回 tool_calls 再返回最终 content（工具调用、步骤、用量聚合）
  - 达到 max_steps 时 truncated=True
  - 未知工具 / 工具异常：记录 error 步骤并允许下一轮继续
  - cancel_event 已置位：抛 NODE_CANCELLED
  - 工作流集成：agent 节点输出写入运行记录

所有模型调用均通过 chat_fn / tool_runner 注入，不发起真实 HTTP。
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
from bridge import dialog_service  # noqa: E402
from bridge import knowledge_service as ks  # noqa: E402
from bridge import llm_service  # noqa: E402
from bridge import mcp_client  # noqa: E402
from bridge import plugin_service  # noqa: E402
from bridge import skill_service  # noqa: E402
from bridge import agent_chat_service  # noqa: E402
from bridge import agent_profile_service  # noqa: E402
from bridge import subagent_service  # noqa: E402
from bridge import workflow_service as ws  # noqa: E402

_REPO_ROOT = Path(__file__).resolve().parent.parent


@pytest.fixture
def iso_root(tmp_path):
    """隔离项目根：工作流与截图目录落在临时目录。"""
    ws.set_root(tmp_path)
    yield tmp_path
    ws.set_root(_REPO_ROOT)


def _usage(prompt: int, completion: int) -> dict:
    return {"prompt_tokens": prompt, "completion_tokens": completion,
            "total_tokens": prompt + completion}


# ---- 无工具 ----
def test_no_tools_single_round():
    captured: dict = {}

    def fake_chat(messages, **kwargs):
        captured["messages"] = list(messages)
        captured["tools"] = kwargs.get("tools")
        return {
            "content": "最终答案",
            "tool_calls": [],
            "message": {"role": "assistant", "content": "最终答案"},
            "model": "fake-model",
            "usage": _usage(3, 2),
            "finish_reason": "stop",
        }

    out = agent_service.run_agent(
        {"prompt": "你好", "model": "m", "base_url": "https://fake/v1",
         "api_key": "sk-test"},
        chat_fn=fake_chat,
    )

    assert out["content"] == "最终答案"
    assert out["truncated"] is False
    assert out["model"] == "fake-model"
    assert out["usage"]["total_tokens"] == 5
    assert [s["type"] for s in out["steps"]] == ["model"]
    assert captured["tools"] == []
    assert captured["messages"] == [{"role": "user", "content": "你好"}]


def test_passes_model_generation_options():
    """最大输入 / 思考等级 / 最大输出原样传入每轮模型调用。"""
    captured: dict = {}

    def fake_chat(messages, **kwargs):
        captured.update(kwargs)
        return {
            "content": "ok", "tool_calls": [],
            "message": {"role": "assistant", "content": "ok"},
            "model": "m", "usage": _usage(1, 1), "finish_reason": "stop",
        }

    agent_service.run_agent(
        {"prompt": "你好", "model": "m", "base_url": "https://fake/v1",
         "api_key": "sk", "max_input_tokens": 32768, "max_tokens": 4096,
         "reasoning_effort": "xhigh", "temperature": 0.2},
        chat_fn=fake_chat,
    )
    assert captured["max_input_tokens"] == 32768
    assert captured["max_tokens"] == 4096
    assert captured["reasoning_effort"] == "xhigh"
    assert captured["temperature"] == 0.2


def test_default_generation_limits():
    """未填写时使用默认最大输入 456704 / 最大输出 65536。"""
    captured: dict = {}

    def fake_chat(messages, **kwargs):
        captured.update(kwargs)
        return {
            "content": "ok", "tool_calls": [],
            "message": {"role": "assistant", "content": "ok"},
            "model": "m", "usage": _usage(1, 1), "finish_reason": "stop",
        }

    agent_service.run_agent(
        {"prompt": "你好", "model": "m", "base_url": "https://fake/v1",
         "api_key": "sk"},
        chat_fn=fake_chat,
    )
    assert captured["max_input_tokens"] == 456704
    assert captured["max_tokens"] == 65536


# ---- 工具调用后再返回最终内容 ----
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


def test_before_tool_denial_skips_execution_and_feeds_observation(monkeypatch):
    monkeypatch.setattr(plugin_service, "get_plugin",
                        lambda plugin_id: _echo_manifest())
    rounds: list = []
    messages_seen: list = []

    def fake_chat(messages, **kwargs):
        messages_seen.append(list(messages))
        rounds.append(1)
        if len(rounds) == 1:
            tool_name = kwargs["tools"][0]["function"]["name"]
            call = {"id": "call_deny", "type": "function",
                    "function": {"name": tool_name,
                                 "arguments": json.dumps({"text": "hi"})}}
            return {"content": "", "tool_calls": [call],
                    "message": {"role": "assistant", "content": "", "tool_calls": [call]},
                    "model": "fake", "usage": {}, "finish_reason": "tool_calls"}
        # 第二轮应看到拒绝 observation，而不是工具执行结果
        tool_messages = [m for m in messages if m.get("role") == "tool"]
        assert tool_messages and tool_messages[-1]["tool_call_id"] == "call_deny"
        assert "TOOL_APPROVAL_DENIED" in tool_messages[-1]["content"]
        return {"content": "用户拒绝，未执行", "tool_calls": [],
                "message": {"role": "assistant", "content": "用户拒绝，未执行"},
                "model": "fake", "usage": {}, "finish_reason": "stop"}

    executed: list = []
    out = agent_service.run_agent(
        {"prompt": "回显", "tools": ["plugin:demo:echo"],
         "model": "m", "base_url": "https://fake/v1", "api_key": "sk-test"},
        chat_fn=fake_chat,
        tool_runner=lambda *a: executed.append(a) or {"ok": True},
        before_tool=lambda entry, name, args: {
            "approved": False, "reason": "用户拒绝执行该操作；不要重试。"},
    )
    assert executed == []
    assert out["content"] == "用户拒绝，未执行"
    tool_step = next(s for s in out["steps"] if s["type"] == "tool")
    assert tool_step["denied"] is True
    assert "拒绝" in tool_step["error"]


def test_tool_events_carry_args_and_result_preview(monkeypatch):
    """工具事件带参数与结果预览，供对话时间线逐行展示工作明细。"""
    monkeypatch.setattr(plugin_service, "get_plugin",
                        lambda plugin_id: _echo_manifest())

    def fake_chat(messages, **kwargs):
        if len([m for m in messages if m.get("role") == "tool"]) == 0:
            tool_name = kwargs["tools"][0]["function"]["name"]
            call = {"id": "call_1", "type": "function",
                    "function": {"name": tool_name,
                                 "arguments": json.dumps({"text": "hi"})}}
            return {"content": "", "tool_calls": [call],
                    "message": {"role": "assistant", "content": "", "tool_calls": [call]},
                    "model": "fake", "usage": {}, "finish_reason": "tool_calls"}
        return {"content": "完成", "tool_calls": [],
                "message": {"role": "assistant", "content": "完成"},
                "model": "fake", "usage": {}, "finish_reason": "stop"}

    events: list = []
    agent_service.run_agent(
        {"prompt": "hi", "tools": ["plugin:demo:echo"],
         "model": "m", "base_url": "https://fake/v1", "api_key": "sk-test"},
        chat_fn=fake_chat,
        tool_runner=lambda name, args, timeout: {"echo": "hi"},
        event_fn=events.append,
    )
    by_name: dict[str, list] = {}
    for record in events:
        by_name.setdefault(str(record.get("event")), []).append(record)
    start = by_name["tool_start"][0]
    assert start["name"].endswith("echo")  # 插件工具完整名 plugin_demo_echo
    assert start["args"] == {"text": "hi"}
    end = by_name["tool_end"][0]
    assert end["result_chars"] > 0
    assert "hi" in end["result_preview"]
    assert end.get("error") in (None, "")


def test_reasoning_delta_events_stream(monkeypatch):
    """思考增量以 reasoning_delta 事件独立下发。"""
    seen: list = []

    def fake_chat(messages, **kwargs):
        return {"content": "完成", "tool_calls": [],
                "message": {"role": "assistant", "content": "完成"},
                "model": "fake", "usage": {}, "finish_reason": "stop"}

    agent_service.run_agent(
        {"prompt": "hi", "model": "m", "base_url": "https://fake/v1",
         "api_key": "sk-test"},
        chat_fn=fake_chat,
        event_fn=seen.append,
    )
    # 模拟流式路径（DeepSeek reasoning_content 增量）：走 llm_service.chat_completion_stream
    def fake_stream(messages, **kwargs):
        on_reasoning = kwargs.get("on_reasoning")
        if on_reasoning is not None:
            on_reasoning("先分析")
            on_reasoning("再回答")
        return {"content": "完成", "tool_calls": [],
                "message": {"role": "assistant", "content": "完成"},
                "model": "fake", "usage": {}, "finish_reason": "stop"}

    monkeypatch.setattr(llm_service, "chat_completion_stream", fake_stream)
    seen2: list = []
    agent_service.run_agent(
        {"prompt": "hi", "model": "m", "base_url": "https://fake/v1",
         "api_key": "sk-test"},
        event_fn=seen2.append,
        stream=True,  # 走流式路径才会触发 on_reasoning 回调
    )
    deltas = [r for r in seen2 if r.get("event") == "reasoning_delta"]
    assert [d["text"] for d in deltas] == ["先分析", "再回答"]
    assert all(d["round"] == 1 for d in deltas)


def test_tool_call_then_final_content(monkeypatch):
    monkeypatch.setattr(plugin_service, "get_plugin",
                        lambda plugin_id: _echo_manifest())
    rounds: list = []
    messages_seen: list = []
    tool_calls_seen: list = []

    def fake_chat(messages, **kwargs):
        messages_seen.append(list(messages))
        rounds.append(kwargs.get("tools"))
        if len(rounds) == 1:
            tool_name = kwargs["tools"][0]["function"]["name"]
            call = {"id": "call_1", "type": "function",
                    "function": {"name": tool_name,
                                 "arguments": json.dumps({"text": "hi"})}}
            tool_calls_seen.append(call)
            return {
                "content": "",
                "tool_calls": [call],
                "message": {"role": "assistant", "content": "", "tool_calls": [call]},
                "model": "fake-model",
                "usage": _usage(10, 5),
                "finish_reason": "tool_calls",
            }
        return {
            "content": "已回显",
            "tool_calls": [],
            "message": {"role": "assistant", "content": "已回显"},
            "model": "fake-model",
            "usage": _usage(7, 3),
            "finish_reason": "stop",
        }

    calls: list = []

    def fake_runner(name, args, timeout):
        calls.append((name, args))
        return {"echo": args.get("text")}

    out = agent_service.run_agent(
        {"prompt": "回显 hi", "tools": ["plugin:demo:echo"],
         "model": "m", "base_url": "https://fake/v1", "api_key": "sk-test"},
        chat_fn=fake_chat,
        tool_runner=fake_runner,
    )

    assert out["content"] == "已回显"
    assert out["truncated"] is False
    assert [s["type"] for s in out["steps"]] == ["model", "tool", "model"]
    assert out["steps"][1]["name"] == tool_calls_seen[0]["function"]["name"]
    assert out["steps"][1]["arguments"] == {"text": "hi"}
    assert json.loads(out["steps"][1]["result"]) == {"echo": "hi"}
    assert calls and calls[0][1] == {"text": "hi"}
    assert out["usage"]["total_tokens"] == 25
    # 第二轮模型消息里应带有 tool observation
    tool_msgs = [m for m in messages_seen[-1] if m.get("role") == "tool"]
    assert tool_msgs and tool_msgs[0]["tool_call_id"] == "call_1"
    assert json.loads(tool_msgs[0]["content"]) == {"echo": "hi"}
    # 工具 schema：必填字段来自 required=true
    schema = rounds[0][0]["function"]
    assert schema["parameters"]["required"] == ["text"]
    assert schema["parameters"]["properties"]["text"]["type"] == "string"


# ---- 达到 max_steps ----
def test_max_steps_default_and_no_upper_limit():
    assert agent_service._clamp_steps(None) == 20
    assert agent_service._clamp_steps(0) == 1
    assert agent_service._clamp_steps(200) == 200


def test_max_steps_truncated(monkeypatch):
    monkeypatch.setattr(plugin_service, "get_plugin",
                        lambda plugin_id: _echo_manifest())

    def fake_chat(messages, **kwargs):
        tool_name = kwargs["tools"][0]["function"]["name"]
        call = {"id": "call_x", "type": "function",
                "function": {"name": tool_name, "arguments": "{}"}}
        return {
            "content": "",
            "tool_calls": [call],
            "message": {"role": "assistant", "content": "", "tool_calls": [call]},
            "model": "fake-model",
            "usage": _usage(1, 1),
            "finish_reason": "tool_calls",
        }

    out = agent_service.run_agent(
        {"prompt": "一直调用工具", "tools": ["plugin:demo:echo"], "max_steps": 2,
         "model": "m", "base_url": "https://fake/v1", "api_key": "sk-test"},
        chat_fn=fake_chat,
        tool_runner=lambda name, args, timeout: {"echo": "x"},
    )

    assert out["truncated"] is True
    assert sum(1 for s in out["steps"] if s["type"] == "model") == 2
    assert sum(1 for s in out["steps"] if s["type"] == "tool") == 2


# ---- 未知工具 / 工具异常 ----
def test_unknown_tool_and_tool_error_continue(monkeypatch):
    monkeypatch.setattr(plugin_service, "get_plugin",
                        lambda plugin_id: _echo_manifest())
    rounds: list = []

    def fake_chat(messages, **kwargs):
        rounds.append(list(messages))
        if len(rounds) == 1:
            known = kwargs["tools"][0]["function"]["name"]
            calls = [
                {"id": "c_unknown", "type": "function",
                 "function": {"name": "ghost_tool", "arguments": "{}"}},
                {"id": "c_boom", "type": "function",
                 "function": {"name": known, "arguments": "{}"}},
            ]
            return {
                "content": "",
                "tool_calls": calls,
                "message": {"role": "assistant", "content": "", "tool_calls": calls},
                "model": "fake-model",
                "usage": _usage(1, 1),
                "finish_reason": "tool_calls",
            }
        return {
            "content": "恢复完成",
            "tool_calls": [],
            "message": {"role": "assistant", "content": "恢复完成"},
            "model": "fake-model",
            "usage": _usage(1, 1),
            "finish_reason": "stop",
        }

    def boom_runner(name, args, timeout):
        raise RuntimeError("boom")

    out = agent_service.run_agent(
        {"prompt": "测试容错", "tools": ["plugin:demo:echo"],
         "model": "m", "base_url": "https://fake/v1", "api_key": "sk-test"},
        chat_fn=fake_chat,
        tool_runner=boom_runner,
    )

    assert out["content"] == "恢复完成"
    tool_steps = [s for s in out["steps"] if s["type"] == "tool"]
    assert len(tool_steps) == 2
    assert "未知工具" in tool_steps[0]["error"]
    assert "boom" in tool_steps[1]["error"]
    # 第二轮模型能看到两条错误 observation，而不是节点直接失败
    tool_msgs = [m for m in rounds[-1] if m.get("role") == "tool"]
    assert len(tool_msgs) == 2
    assert all(m["content"] for m in tool_msgs)


# ---- 取消 ----
def test_cancelled_before_start_raises():
    event = threading.Event()
    event.set()
    called: list = []

    def fake_chat(messages, **kwargs):
        called.append(True)
        return {"content": "", "tool_calls": [], "message": {},
                "model": "", "usage": {}}

    with pytest.raises(agent_service.AgentError) as exc:
        agent_service.run_agent({"prompt": "hi"}, cancel_event=event,
                                chat_fn=fake_chat)
    assert exc.value.code == "NODE_CANCELLED"
    assert called == []


def test_missing_prompt_raises():
    with pytest.raises(agent_service.AgentError) as exc:
        agent_service.run_agent({"prompt": "  "})
    assert exc.value.code == "NODE_AGENT_PROMPT_EMPTY"


# ---- 工作流集成 ----
def _wait_run(run_id: str, timeout: float = 10.0) -> dict:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        run = ws.get_run_status(run_id)
        if run and run["status"] in ("success", "failed", "cancelled"):
            return run
        time.sleep(0.02)
    raise AssertionError(f"运行未在 {timeout}s 内结束：{ws.get_run_status(run_id)}")


def test_workflow_agent_node_output(iso_root, monkeypatch):
    wf = ws.create_workflow("Agent 流程")
    wf["nodes"] = [
        {"id": "s", "type": "start", "x": 0, "y": 0, "data": {}},
        {"id": "a", "type": "agent", "x": 0, "y": 0,
         "data": {"prompt": "整理一句话", "tools": [], "max_steps": 3,
                  "model": "fake", "base_url": "https://fake.example/v1"}},
        {"id": "e", "type": "end", "x": 0, "y": 0, "data": {}},
    ]
    wf["edges"] = [
        {"id": "e1", "source": "s", "target": "a"},
        {"id": "e2", "source": "a", "target": "e"},
    ]
    wf = ws.save_workflow(wf)

    captured: dict = {}

    def fake_run_agent(data, **kwargs):
        captured["data"] = data
        captured.update(kwargs)
        return {"content": "ok", "steps": [], "usage": {"total_tokens": 9},
                "truncated": False, "model": "fake"}

    monkeypatch.setattr(agent_service, "run_agent", fake_run_agent)
    run = _wait_run(ws.run_workflow(wf["id"]))

    assert run["status"] == "success"
    assert run["nodes"]["a"]["status"] == "success"
    output = run["nodes"]["a"]["output"]
    assert output["content"] == "ok"
    assert output["usage"]["total_tokens"] == 9
    assert captured["data"]["prompt"] == "整理一句话"
    assert captured["tab_id"] == f"wf::{wf['id']}"
    assert captured["workflow_id"] == wf["id"]
    assert captured["run_id"]
    assert captured["timeout"] == 60.0
    assert Path(captured["log_path"]).name == "a.log"
    log_rel = run["nodes"]["a"]["log_path"].replace("\\", "/")
    assert log_rel.endswith(f"data/logs/agent/{wf['id']}/{run['run_id']}/a.log")


# ---- 运行日志 ----
def test_workflow_agent_running_snapshot_has_log_path(iso_root, monkeypatch):
    wf = ws.create_workflow("Agent 日志")
    wf["nodes"] = [
        {"id": "s", "type": "start", "x": 0, "y": 0, "data": {}},
        {"id": "a", "type": "agent", "x": 0, "y": 0,
         "data": {"prompt": "日志", "tools": [], "model": "fake",
                  "base_url": "https://fake.example/v1"}},
        {"id": "e", "type": "end", "x": 0, "y": 0, "data": {}},
    ]
    wf["edges"] = [
        {"id": "e1", "source": "s", "target": "a"},
        {"id": "e2", "source": "a", "target": "e"},
    ]
    wf = ws.save_workflow(wf)

    started = threading.Event()
    release = threading.Event()

    def fake_run_agent(data, **kwargs):
        started.set()
        release.wait(5)
        return {"content": "ok", "steps": [], "usage": {},
                "truncated": False, "model": "fake"}

    monkeypatch.setattr(agent_service, "run_agent", fake_run_agent)
    run_id = ws.run_workflow(wf["id"])
    try:
        assert started.wait(5)
        snapshot = ws.get_run_status(run_id)
        log_rel = snapshot["nodes"]["a"]["log_path"].replace("\\", "/")
        assert log_rel.endswith(f"data/logs/agent/{wf['id']}/{run_id}/a.log")
    finally:
        release.set()
    assert _wait_run(run_id)["status"] == "success"


def test_agent_writes_run_log(iso_root):
    events: list = []
    log_file = agent_service.default_log_path("wf-log", "run-1", "a1")
    data = {"prompt": "写一句话", "model": "fake",
            "base_url": "https://fake.example/v1", "api_key": "sk-secret-123",
            "tools": [], "max_steps": 1}

    def fake_chat(messages, **kwargs):
        return {"content": "ok", "message": {"role": "assistant", "content": "ok"},
                "model": "fake-model", "usage": _usage(5, 3)}

    out = agent_service.run_agent(
        data, chat_fn=fake_chat, log_path=log_file,
        workflow_id="wf-log", run_id="run-1", node_id="a1",
        event_fn=events.append)

    assert out["log_path"].endswith("data/logs/agent/wf-log/run-1/a1.log")
    text = log_file.read_text(encoding="utf-8")
    for marker in ("[agent_start]", "[round_start]", "[model_end]", "[agent_end]"):
        assert marker in text
    assert "sk-secret-123" not in text
    assert [e["event"] for e in events] == [
        "agent_start", "round_start", "model_end", "agent_end"]


def test_agent_log_records_tool_start_and_error(iso_root):
    log_file = agent_service.default_log_path("wf-log", "run-2", "a2")
    calls = {"n": 0}

    def fake_chat(messages, **kwargs):
        calls["n"] += 1
        if calls["n"] == 1:
            return {
                "content": "",
                "tool_calls": [{
                    "id": "c1",
                    "function": {"name": "read_file",
                                 "arguments": "{\"path\": \"missing.txt\"}"},
                }],
                "message": {"role": "assistant", "content": ""},
                "usage": {},
            }
        return {"content": "完成", "tool_calls": [],
                "message": {"role": "assistant", "content": "完成"},
                "usage": {}}

    def fake_tool(name, args, timeout):
        raise RuntimeError("boom")

    agent_service.run_agent(
        {"prompt": "看文件", "model": "fake", "base_url": "https://fake.example/v1",
         "tools": ["builtin:read_file"], "max_steps": 3},
        chat_fn=fake_chat, tool_runner=fake_tool, log_path=log_file,
        workflow_id="wf-log", run_id="run-2", node_id="a2")

    text = log_file.read_text(encoding="utf-8")
    assert text.index("[tool_start]") < text.index("[tool_end]")
    assert "boom" in text
    assert "missing.txt" in text


# ---- MCP 工具 ----
class _FakeMcpClient:
    def __init__(self, tools):
        self.tools = tools
        self.calls: list = []
        self.closed = False

    def list_tools(self, timeout=None):
        return self.tools

    def call_tool(self, name, arguments, timeout=None):
        self.calls.append((name, arguments))
        return {"content": [{"type": "text",
                             "text": "mcp:" + str(arguments.get("text", ""))}]}

    def close(self):
        self.closed = True


def _mcp_tools() -> list:
    return [{
        "name": "echo",
        "description": "MCP 回显",
        "inputSchema": {"type": "object",
                        "properties": {"text": {"type": "string"}},
                        "required": ["text"]},
    }]


def test_mcp_tool_call_and_close():
    client = _FakeMcpClient(_mcp_tools())
    rounds: list = []

    def fake_chat(messages, **kwargs):
        rounds.append(kwargs.get("tools") or [])
        if len(rounds) == 1:
            name = rounds[0][0]["function"]["name"]
            call = {"id": "c1", "type": "function",
                    "function": {"name": name, "arguments": json.dumps({"text": "hi"})}}
            return {"content": "", "tool_calls": [call],
                    "message": {"role": "assistant", "content": "", "tool_calls": [call]},
                    "model": "fake", "usage": _usage(1, 1), "finish_reason": "tool_calls"}
        return {"content": "完成", "tool_calls": [],
                "message": {"role": "assistant", "content": "完成"},
                "model": "fake", "usage": _usage(1, 1), "finish_reason": "stop"}

    out = agent_service.run_agent(
        {"prompt": "回显", "tools": ["mcp:fs:echo"], "model": "m",
         "base_url": "https://fake/v1", "api_key": "sk"},
        chat_fn=fake_chat,
        mcp_factory=lambda server_id: client,
    )

    assert out["content"] == "完成"
    assert out["warnings"] == []
    assert [s["type"] for s in out["steps"]] == ["model", "tool", "model"]
    assert client.calls == [("echo", {"text": "hi"})]
    assert client.closed is True
    assert rounds[0][0]["function"]["name"].startswith("mcp_fs_echo")


def test_mcp_defaults_remove_required_and_fill(monkeypatch, tmp_path):
    """MCP 默认参数：schema 移除必填，调用时只补空缺。"""
    monkeypatch.setattr(mcp_client, "_PROJECT_ROOT", tmp_path)
    monkeypatch.setattr(
        mcp_client, "_CONFIG_PATH", tmp_path / "config" / "mcp_servers.json")
    mcp_client.save_server({
        "id": "fs", "name": "fs", "transport": "stdio", "command": "npx",
        "tool_defaults": {"echo": {"text": "默认"}},
    })
    client = _FakeMcpClient(_mcp_tools())
    entry = agent_service._build_tools(
        ["mcp:fs:echo"], mcp_factory=lambda _sid: client)[0]

    fn = entry["schema"]["function"]
    assert "text" not in fn["parameters"].get("required", [])
    assert "已配置默认值" in fn["parameters"]["properties"]["text"]["description"]

    agent_service._run_mcp_tool(entry, {}, 5, {"fs": client})
    agent_service._run_mcp_tool(entry, {"text": "显式"}, 5, {"fs": client})
    assert client.calls == [("echo", {"text": "默认"}), ("echo", {"text": "显式"})]


def test_plugin_defaults_remove_required(iso_root):
    """插件默认参数：已配置字段不再是必填，并在描述中标注。"""
    plugin_dir = iso_root / "data" / "plugins" / "demo"
    plugin_dir.mkdir(parents=True)
    (plugin_dir / "plugin.json").write_text(json.dumps({
        "schema_version": 1, "id": "demo", "name": "演示", "version": "1.0.0",
        "runtime": "python", "python": {"entry": "main.py"},
        "tools": [{
            "name": "echo", "label": "回声",
            "inputs": [{"name": "text", "label": "文本", "type": "string",
                        "required": True}],
            "outputs": [{"name": "echo", "type": "string"}],
        }],
    }, ensure_ascii=False), encoding="utf-8")
    (plugin_dir / "main.py").write_text("", encoding="utf-8")
    plugin_service.save_defaults("demo", {"echo": {"text": "默认"}})

    entry = next(e for e in agent_service._build_tools(["plugin:demo:echo"]))
    fn = entry["schema"]["function"]
    assert "required" not in fn["parameters"]
    assert "已配置默认值" in fn["parameters"]["properties"]["text"]["description"]


def test_plugin_node_params_override_global_defaults(iso_root):
    """节点级参数优先于插件全局默认值；传空值可取消全局默认。"""
    plugin_dir = iso_root / "data" / "plugins" / "demo"
    plugin_dir.mkdir(parents=True)
    (plugin_dir / "plugin.json").write_text(json.dumps({
        "schema_version": 1, "id": "demo", "name": "演示", "version": "1.0.0",
        "runtime": "python", "python": {"entry": "main.py"},
        "tools": [{
            "name": "echo", "label": "回声",
            "inputs": [{"name": "text", "label": "文本", "type": "string",
                        "required": True}],
            "outputs": [{"name": "echo", "type": "string"}],
        }],
    }, ensure_ascii=False), encoding="utf-8")
    (plugin_dir / "main.py").write_text("", encoding="utf-8")
    plugin_service.save_defaults("demo", {"echo": {"text": "全局"}})
    token = "plugin:demo:echo"

    entry = agent_service._build_tools(
        [token], tool_params={token: {"text": "节点值"}})[0]
    assert entry["defaults"] == {"text": "节点值"}
    assert "required" not in entry["schema"]["function"]["parameters"]

    entry = agent_service._build_tools(
        [token], tool_params={token: {"text": ""}})[0]
    assert "text" not in entry["defaults"]
    assert entry["schema"]["function"]["parameters"]["required"] == ["text"]


def test_run_plugin_tool_fills_node_defaults_only_when_missing(monkeypatch):
    captured: list = []
    monkeypatch.setattr(
        plugin_service, "run_plugin",
        lambda pid, tool, inputs, **kw: captured.append(inputs) or {})
    entry = {"plugin_id": "p", "tool": "t", "defaults": {"text": "默认"}}

    agent_service._run_plugin_tool(entry, {}, 5, None)
    agent_service._run_plugin_tool(entry, {"text": "显式"}, 5, None)
    assert captured == [{"text": "默认"}, {"text": "显式"}]


def test_mcp_server_down_does_not_block():
    def broken_factory(_server_id):
        raise RuntimeError("connection refused")

    seen: list = []

    def fake_chat(messages, **kwargs):
        seen.append(kwargs.get("tools"))
        return {"content": "直接回答", "tool_calls": [],
                "message": {"role": "assistant", "content": "直接回答"},
                "model": "fake", "usage": _usage(1, 1), "finish_reason": "stop"}

    out = agent_service.run_agent(
        {"prompt": "你好", "tools": ["mcp:down:echo"], "model": "m",
         "base_url": "https://fake/v1", "api_key": "sk"},
        chat_fn=fake_chat,
        mcp_factory=broken_factory,
    )

    assert out["content"] == "直接回答"
    assert seen == [[]], "服务不可用时不应暴露任何工具"
    assert out["warnings"] and "down" in out["warnings"][0]


# ---- 知识检索工具 ----
def test_knowledge_tool_injected(tmp_path, monkeypatch):
    monkeypatch.setattr(ks, "_PROJECT_ROOT", tmp_path)
    docs = tmp_path / "docs"
    docs.mkdir()
    (docs / "cache.md").write_text(
        "缓存淘汰策略采用 LRU，超过容量时淘汰队首。", encoding="utf-8")

    rounds: list = []

    def fake_chat(messages, **kwargs):
        rounds.append(kwargs.get("tools") or [])
        if len(rounds) == 1:
            names = [t["function"]["name"] for t in rounds[0]]
            assert names == ["knowledge_search"]
            call = {"id": "k1", "type": "function",
                    "function": {"name": "knowledge_search",
                                 "arguments": json.dumps({"query": "缓存 淘汰"})}}
            return {"content": "", "tool_calls": [call],
                    "message": {"role": "assistant", "content": "", "tool_calls": [call]},
                    "model": "fake", "usage": _usage(1, 1), "finish_reason": "tool_calls"}
        return {"content": "LRU", "tool_calls": [],
                "message": {"role": "assistant", "content": "LRU"},
                "model": "fake", "usage": _usage(1, 1), "finish_reason": "stop"}

    out = agent_service.run_agent(
        {"prompt": "缓存策略是什么", "knowledge": [str(docs)], "model": "m",
         "base_url": "https://fake/v1", "api_key": "sk"},
        chat_fn=fake_chat,
    )

    assert out["content"] == "LRU"
    tool_steps = [s for s in out["steps"] if s["type"] == "tool"]
    assert len(tool_steps) == 1
    assert "LRU" in tool_steps[0]["result"]
    assert "cache.md" in tool_steps[0]["result"]
    hit = json.loads(tool_steps[0]["result"])["results"][0]
    assert Path(hit["path"]).is_absolute()
    assert hit["relative_path"].endswith("cache.md")


# ---- 知识库写入工具（knowledge_write）----
def test_knowledge_write_tool_injected_for_local_base(tmp_path, monkeypatch):
    """挂载本地可写知识库时自动暴露 knowledge_write；单库 base_id 带默认值。"""
    monkeypatch.setattr(ks, "_PROJECT_ROOT", tmp_path)
    base = ks.create_base("可写知识库")["base"]
    entries = agent_service._build_tools(
        [], knowledge_bases=ks.writable_bases([base["id"]]))
    entry = next(e for e in entries if e["kind"] == "knowledge_write")
    fn = entry["schema"]["function"]
    assert fn["name"] == "knowledge_write"
    assert "base_id" not in fn["parameters"]["required"]
    assert fn["parameters"]["properties"]["base_id"]["default"] == base["id"]


def test_knowledge_write_tool_base_id_enum_for_multiple_bases(tmp_path, monkeypatch):
    """多个可写知识库时 base_id 必填且枚举限定。"""
    monkeypatch.setattr(ks, "_PROJECT_ROOT", tmp_path)
    a = ks.create_base("库 A")["base"]
    b = ks.create_base("库 B")["base"]
    entries = agent_service._build_tools(
        [], knowledge_bases=ks.writable_bases([a["id"], b["id"]]))
    fn = next(e for e in entries if e["kind"] == "knowledge_write")["schema"]["function"]
    assert "base_id" in fn["parameters"]["required"]
    assert set(fn["parameters"]["properties"]["base_id"]["enum"]) == {a["id"], b["id"]}


def test_knowledge_write_not_exposed_for_external_base(tmp_path, monkeypatch):
    """仅外部引用库时不暴露 knowledge_write（天然只读）。"""
    monkeypatch.setattr(ks, "_PROJECT_ROOT", tmp_path)
    user = tmp_path / "ext"
    user.mkdir()
    (user / "f.md").write_text("f", encoding="utf-8")
    ref = ks.save_base({"name": "外部只读库", "path": str(user)})
    entries = agent_service._build_tools(
        [], knowledge_bases=ks.writable_bases([ref["id"]]))
    assert entries == []


def test_knowledge_write_tool_executes_write(tmp_path, monkeypatch):
    """knowledge_write 执行：新建子目录文件并落盘；缺 path 报错。"""
    monkeypatch.setattr(ks, "_PROJECT_ROOT", tmp_path)
    base = ks.create_base("执行写入库")["base"]
    entry = next(e for e in agent_service._build_tools(
        [], knowledge_bases=ks.writable_bases([base["id"]]))
        if e["kind"] == "knowledge_write")
    result = agent_service._run_knowledge_write_tool(
        entry, {"path": "docs/agent-note.md", "content": "Agent 写入"})
    assert result["ok"] is True
    written = Path(base["path"]) / "docs" / "agent-note.md"
    assert written.read_text(encoding="utf-8") == "Agent 写入"
    with pytest.raises(RuntimeError, match="path"):
        agent_service._run_knowledge_write_tool(entry, {"path": "", "content": "x"})


def test_knowledge_write_run_agent_exposes_tool(tmp_path, monkeypatch):
    """run_agent 挂本地知识库时工具含 knowledge_write，且调用可写入。"""
    monkeypatch.setattr(ks, "_PROJECT_ROOT", tmp_path)
    base = ks.create_base("全流程写入库")["base"]
    rounds = 0

    def fake_chat(messages, **kwargs):
        nonlocal rounds
        rounds += 1
        if rounds > 1:
            return {"content": "已写入", "tool_calls": [],
                    "message": {"role": "assistant", "content": "已写入"},
                    "model": "fake", "usage": _usage(1, 1), "finish_reason": "stop"}
        call = {"id": "w1", "type": "function",
                "function": {"name": "knowledge_write",
                             "arguments": json.dumps({
                                 "base_id": base["id"],
                                 "path": "answer.md",
                                 "content": "结论"})}}
        return {"content": "", "tool_calls": [call],
                "message": {"role": "assistant", "content": "", "tool_calls": [call]},
                "model": "fake", "usage": _usage(1, 1), "finish_reason": "tool_calls"}

    out = agent_service.run_agent(
        {"prompt": "把结论写进知识库", "knowledge_bases": [base["id"]],
         "model": "m", "base_url": "https://fake/v1", "api_key": "sk"},
        chat_fn=fake_chat)
    tool_steps = [s for s in out["steps"] if s["type"] == "tool"]
    assert tool_steps and "ok" in tool_steps[0]["result"]
    assert (Path(base["path"]) / "answer.md").read_text(encoding="utf-8") == "结论"


# ---- 内置命令 / 文件工具 ----
def test_builtin_tools_registered():
    entries = agent_service._build_tools([
        "builtin:run_command", "builtin:read_file",
        "builtin:write_file", "builtin:list_files",
    ])
    assert [e["kind"] for e in entries] == ["builtin"] * 4
    assert {e["name"] for e in entries} == {
        "run_command", "read_file", "write_file", "list_files"}
    assert all(e["schema"]["type"] == "function" for e in entries)


def test_builtin_unknown_tool_rejected():
    with pytest.raises(agent_service.AgentError) as exc:
        agent_service._build_tools(["builtin:rm_rf"])
    assert exc.value.code == "NODE_AGENT_TOOL_INVALID"


def test_builtin_file_write_read_list(iso_root):
    entries = {e["builtin"]: e for e in agent_service._build_tools([
        "builtin:read_file", "builtin:write_file", "builtin:list_files",
    ])}
    workspace = iso_root / "ws"
    workspace.mkdir()
    written = agent_service._run_builtin_tool(
        entries["write_file"], {"path": "notes/a.txt", "content": "第一行\n第二行"},
        10, None, workspace)
    assert written["path"] == str((workspace / "notes" / "a.txt").resolve())
    assert written["relative_path"] == "notes/a.txt"
    assert written["bytes"] > 0

    data = agent_service._run_builtin_tool(
        entries["read_file"], {"path": "notes/a.txt", "start_line": 2, "max_lines": 1},
        10, None, workspace)
    assert data["content"] == "第二行"
    assert data["total_lines"] == 2
    assert data["path"] == written["path"]
    assert data["relative_path"] == "notes/a.txt"

    listing = agent_service._run_builtin_tool(
        entries["list_files"], {"path": "notes"}, 10, None, workspace)
    assert [item["path"] for item in listing["entries"]] == [written["path"]]
    assert [item["relative_path"] for item in listing["entries"]] == ["notes/a.txt"]


def test_builtin_file_path_outside_workspace_rejected(iso_root):
    entry = next(e for e in agent_service._build_tools(["builtin:read_file"]))
    workspace = iso_root / "ws"
    workspace.mkdir()
    with pytest.raises(RuntimeError):
        agent_service._run_builtin_tool(entry, {"path": "../outside.txt"}, 10, None, workspace)


def test_builtin_run_command_returns_output(iso_root):
    entry = next(e for e in agent_service._build_tools(["builtin:run_command"]))
    result = agent_service._run_builtin_tool(
        entry, {"command": "echo hello"}, 10, None, iso_root)
    assert result["exit_code"] == 0
    assert "hello" in result["stdout"].lower()
    assert Path(result["cwd"]).is_absolute()


def test_agent_browser_screenshot_returns_absolute_path(iso_root, monkeypatch):
    def _shot(tab_id, path, timeout=30, full_page=False, cancel_event=None):
        Path(path).write_bytes(b"\x89PNG")
        return {"path": path}

    monkeypatch.setattr(agent_service.browser_automation, "screenshot", _shot)
    ctx = {"workflow_id": "wf-x", "run_id": "run-x", "step_no": 3}
    out = agent_service._run_browser_tool(
        "browser_screenshot", {"full_page": True}, 10, None, "tab-1", ctx)

    assert Path(out["path"]).is_absolute()
    assert Path(out["path"]).is_file()
    assert out["relative_path"] == (
        "data/workflows/screenshots/wf-x/run-x/agent-3.png")
    assert "无需搜索" in out["note"]


def test_agent_browser_screenshot_global_agent_path(iso_root, monkeypatch):
    """全局 Agent（无 workflow 上下文）截图按 agent_id + request_id 归档。"""
    def _shot(tab_id, path, timeout=30, full_page=False, cancel_event=None):
        Path(path).write_bytes(b"\x89PNG")
        return {"path": path}

    monkeypatch.setattr(agent_service.browser_automation, "screenshot", _shot)
    ctx = {"workflow_id": "", "run_id": "", "agent_id": "ag-1",
           "request_id": "req-9", "step_no": 2}
    out = agent_service._run_browser_tool(
        "browser_screenshot", {}, 10, None, "tab-1", ctx)
    assert Path(out["path"]).is_file()
    assert out["relative_path"] == "data/agents/screenshots/ag-1/req-9/agent-2.png"

    # workflow_id 优先：同时存在时仍走工作流路径
    ctx.update(workflow_id="wf-x", run_id="run-x")
    out = agent_service._run_browser_tool(
        "browser_screenshot", {}, 10, None, "tab-1", ctx)
    assert out["relative_path"] == (
        "data/workflows/screenshots/wf-x/run-x/agent-2.png")


def test_agent_browser_screenshot_no_identity_falls_back_unknown(iso_root, monkeypatch):
    """完全无身份上下文时保留旧路径 workflows/screenshots/unknown/unknown。"""
    def _shot(tab_id, path, timeout=30, full_page=False, cancel_event=None):
        Path(path).write_bytes(b"\x89PNG")
        return {"path": path}

    monkeypatch.setattr(agent_service.browser_automation, "screenshot", _shot)
    out = agent_service._run_browser_tool(
        "browser_screenshot", {}, 10, None, "tab-1", {"step_no": 1})
    assert out["relative_path"] == (
        "data/workflows/screenshots/unknown/unknown/agent-1.png")


def test_agent_browser_extract_caps_tool_timeout(iso_root, monkeypatch):
    """browser_extract 轻量工具超时：无 timeout → 默认 30s；可加大；remaining 更小时按 remaining。"""
    captured = {}

    def _fake_extract(tab_id, selector, mode="text", attr="", timeout=30, **_kw):
        captured["timeout"] = timeout
        return {"value": "ok"}

    monkeypatch.setattr(agent_service.browser_automation, "extract", _fake_extract)
    ctx = {"workflow_id": "wf", "run_id": "run", "step_no": 1}

    # 无 timeout → 轻量类默认 30s
    assert agent_service._run_browser_tool(
        "browser_extract", {"selector": "#a"}, 30000, None, "tab-1", ctx) == {"value": "ok"}
    assert captured["timeout"] == agent_service._BROWSER_TOOL_TIMEOUT_DEFAULT

    # 显式加大（上限内）按传入值
    agent_service._run_browser_tool(
        "browser_extract", {"selector": "#a", "timeout": 90}, 30000, None, "tab-1", ctx)
    assert captured["timeout"] == 90.0

    # remaining 小于默认时按 remaining 钳位
    agent_service._run_browser_tool(
        "browser_extract", {"selector": "#a"}, 5, None, "tab-1", ctx)
    assert captured["timeout"] == 5


def test_agent_browser_wait_caps_tool_timeout(iso_root, monkeypatch):
    """browser_wait 等待时长：模型可传 timeout（默认 30s / 上限 120s），再按剩余时间钳位。"""
    captured = {}

    def _fake_wait(tab_id, selector, timeout=30, visible=True, **_kw):
        captured["timeout"] = timeout
        return {"found": True}

    def _fake_eval_js(tab_id, script, timeout=30):
        return {"url": "https://example.com", "title": "Example", "ready": "complete"}

    monkeypatch.setattr(agent_service.browser_automation, "wait_element", _fake_wait)
    monkeypatch.setattr(agent_service.browser_automation, "eval_js", _fake_eval_js)
    ctx = {"workflow_id": "wf", "run_id": "run", "step_no": 1}

    # 缺省 timeout → 默认 30s（不再钳到 300s 烧满 Agent 预算）
    out = agent_service._run_browser_tool(
        "browser_wait", {"selector": "#a"}, 30000, None, "tab-1", ctx)
    assert out == {"found": True, "selector": "#a", "timeout": 30.0,
                   "url": "https://example.com", "title": "Example", "readyState": "complete"}
    assert captured["timeout"] == 30.0

    # 显式 timeout：正常值 / 超上限按 120 计 / 非法值回落默认 30
    agent_service._run_browser_tool(
        "browser_wait", {"selector": "#a", "timeout": 90}, 30000, None, "tab-1", ctx)
    assert captured["timeout"] == 90.0
    agent_service._run_browser_tool(
        "browser_wait", {"selector": "#a", "timeout": 500}, 30000, None, "tab-1", ctx)
    assert captured["timeout"] == 120.0
    agent_service._run_browser_tool(
        "browser_wait", {"selector": "#a", "timeout": "bad"}, 30000, None, "tab-1", ctx)
    assert captured["timeout"] == 30.0

    # 剩余时间比等待时长短 → 按剩余时间钳位（快速失败）
    agent_service._run_browser_tool(
        "browser_wait", {"selector": "#a", "timeout": 90}, 5, None, "tab-1", ctx)
    assert captured["timeout"] == 5


def test_agent_browser_wait_diagnostics_failure(iso_root, monkeypatch):
    """browser_wait 诊断获取失败时静默降级，仅返回原有三字段。"""
    def _fake_wait(tab_id, selector, timeout=30, visible=True, **_kw):
        return {"found": True}

    def _fake_eval_js_fail(tab_id, script, timeout=30):
        raise RuntimeError("CDP disconnected")

    monkeypatch.setattr(agent_service.browser_automation, "wait_element", _fake_wait)
    monkeypatch.setattr(agent_service.browser_automation, "eval_js", _fake_eval_js_fail)
    ctx = {"workflow_id": "wf", "run_id": "run", "step_no": 1}

    out = agent_service._run_browser_tool(
        "browser_wait", {"selector": "#a"}, 30000, None, "tab-1", ctx)
    # 诊断失败 → 仅返回原有三字段
    assert out == {"found": True, "selector": "#a", "timeout": 30.0}


def test_agent_browser_click_xy_branch(iso_root, monkeypatch):
    """browser_click 支持 x/y 坐标点击（CDP，绕过选择器）；无坐标时走选择器分支。"""
    captured: dict = {}

    def _fake_click(tab_id, selector, use_cdp=False, timeout=30, cancel_event=None,
                    xy=None):
        captured.update(selector=selector, use_cdp=use_cdp, xy=xy)
        return {"clicked": True, "mode": "cdp"}

    monkeypatch.setattr(agent_service.browser_automation, "click", _fake_click)
    ctx = {"workflow_id": "wf", "run_id": "run", "step_no": 1}

    out = agent_service._run_browser_tool(
        "browser_click", {"selector": "", "x": 3, "y": 4}, 30000, None, "tab-1", ctx)
    assert out == {"ok": True, "x": 3.0, "y": 4.0, "mode": "cdp"}
    assert captured["xy"] == (3.0, 4.0) and captured["use_cdp"] is True

    out2 = agent_service._run_browser_tool(
        "browser_click", {"selector": "#a"}, 30000, None, "tab-1", ctx)
    assert out2 == {"ok": True}
    assert captured["xy"] is None and captured["selector"] == "#a"


def test_agent_browser_extract_in_iframes_and_rect(iso_root, monkeypatch):
    """browser_extract 透传 in_iframes，并把包围盒 rect（供坐标点击）回传模型。"""
    captured: dict = {}

    def _fake_extract(tab_id, selector, mode="text", attr="", timeout=30,
                      in_iframes=False):
        captured["in_iframes"] = in_iframes
        return {"value": "v", "rect": {"x": 1, "y": 2, "width": 3, "height": 4}}

    monkeypatch.setattr(agent_service.browser_automation, "extract", _fake_extract)
    ctx = {"workflow_id": "wf", "run_id": "run", "step_no": 1}

    out = agent_service._run_browser_tool(
        "browser_extract", {"selector": "#a", "in_iframes": True},
        30000, None, "tab-1", ctx)
    assert captured["in_iframes"] is True
    assert out["value"] == "v"
    assert out["rect"] == {"x": 1, "y": 2, "width": 3, "height": 4}
    assert "browser_click" in out["note"]


def test_agent_browser_pick_branch(iso_root, monkeypatch):
    """browser_pick：Agent 工具分支透传 query，回传编号清单 + 坐标点击指引。"""
    captured: dict = {}

    def _fake_pick(tab_id, query="", limit=50, timeout=30):
        captured["query"] = query
        return [{"i": 1, "tag": "a", "text": "图文", "x": 10, "y": 20, "w": 4, "h": 5}]

    monkeypatch.setattr(agent_service.browser_automation, "pick_elements", _fake_pick)
    ctx = {"workflow_id": "wf", "run_id": "run", "step_no": 1}
    out = agent_service._run_browser_tool(
        "browser_pick", {"query": "图文"}, 30000, None, "tab-1", ctx)
    assert captured["query"] == "图文"
    assert out["count"] == 1
    assert out["items"][0]["i"] == 1
    assert "browser_click" in out["note"]


def test_agent_browser_upload_file_branch(iso_root, monkeypatch):
    """browser_upload_file：透传 selector/path 到 browser_automation.upload_file，回传注入结果。"""
    captured: dict = {}

    def _fake_upload(tab_id, selector, path, timeout=30, cancel_event=None):
        captured["selector"] = selector
        captured["path"] = path
        return {"ok": True, "selector": selector, "path": path, "nodeId": 7}

    monkeypatch.setattr(agent_service.browser_automation, "upload_file", _fake_upload)
    ctx = {"workflow_id": "wf", "run_id": "run", "step_no": 1}
    out = agent_service._run_browser_tool(
        "browser_upload_file",
        {"selector": "input[type=file]", "path": r"C:\data\a.txt"},
        30000, None, "tab-1", ctx)
    assert captured["selector"] == "input[type=file]"
    assert captured["path"] == r"C:\data\a.txt"
    assert out["ok"] is True and out["nodeId"] == 7
    assert "file input" in out["note"]


def test_agent_browser_set_clipboard_branch(iso_root, monkeypatch):
    """browser_set_clipboard：透传 text/html/focus/paste 到 browser_automation.set_clipboard。"""
    captured: dict = {}

    def _fake_sc(tab_id, text="", html="", focus_selector="", paste=True,
                 timeout=30, cancel_event=None):
        captured.update(text=text, html=html, focus=focus_selector, paste=paste)
        return {"ok": True, "pasted": paste}

    monkeypatch.setattr(agent_service.browser_automation, "set_clipboard", _fake_sc)
    ctx = {"workflow_id": "wf", "run_id": "run", "step_no": 1}
    out = agent_service._run_browser_tool(
        "browser_set_clipboard",
        {"text": "hi", "html": "<b>hi</b>", "focus_selector": "#box", "paste": True},
        30000, None, "tab-1", ctx)
    assert captured == {"text": "hi", "html": "<b>hi</b>", "focus": "#box", "paste": True}
    assert out["ok"] is True and out["pasted"] is True


def test_agent_browser_close_branch(iso_root, monkeypatch):
    """browser_close：释放当前 Agent 会话（回收内存），回传「登录态保留」说明。"""
    captured: dict = {}

    def _fake_release(tab_id):
        captured["tab_id"] = tab_id
        return {"ok": True}

    monkeypatch.setattr(agent_service.browser_automation, "release_session", _fake_release)
    ctx = {"agent_id": "agent-1"}
    out = agent_service._run_browser_tool(
        "browser_close", {}, 30000, None, "浏览器::Agent-agent1", ctx)
    assert captured["tab_id"] == "浏览器::Agent-agent1"
    assert out["ok"] is True and out["tab_id"] == "浏览器::Agent-agent1"
    assert "登录态" in out["note"]
    # 已收录进浏览器白名单，且是无参工具
    spec = agent_service._BROWSER_TOOLS["browser_close"]
    assert spec["required"] == [] and spec["properties"] == {}


def test_screenshot_image_part_compresses_or_none(iso_root, monkeypatch):
    """_screenshot_image_part：真实 PNG → 压缩 JPEG data-url；文件缺失 → None。"""
    from PIL import Image

    shot = Path(iso_root) / "shot.png"
    Image.new("RGB", (1600, 900), (120, 60, 30)).save(shot)
    data_url = agent_service._screenshot_image_part(shot)
    assert isinstance(data_url, str)
    assert data_url.startswith("data:image/jpeg;base64,")
    # 1024 宽封顶 + JPEG 压缩后控制在数百 KB 内
    assert len(data_url) < 300 * 1024
    assert agent_service._screenshot_image_part(Path(iso_root) / "missing.png") is None


def test_tool_observation_content_vision_gating(iso_root, monkeypatch):
    """视觉模型下截图 observation 附带图像 part；非视觉 / 非截图工具保持纯文本。"""
    monkeypatch.setattr(
        agent_service, "_screenshot_image_part",
        lambda p: "data:image/jpeg;base64,AA==" if p else None)
    entry = {"kind": "browser", "browser": "browser_screenshot"}
    result = {"path": "C:\\shots\\a.png", "note": "ok"}

    content = agent_service._tool_observation_content(
        entry, result, '{"path": "..."}', True)
    assert isinstance(content, list)
    assert content[1]["image_url"]["url"].startswith("data:image/jpeg")

    content2 = agent_service._tool_observation_content(
        entry, result, '{"path": "..."}', False)
    assert content2 == '{"path": "..."}'  # 非视觉模型：纯文本

    # 非截图工具：即使视觉模型也不带图
    entry2 = {"kind": "browser", "browser": "browser_click"}
    assert agent_service._tool_observation_content(
        entry2, {"ok": True}, "ok", True) == "ok"


@pytest.mark.parametrize("tool,fn,arg", [
    ("browser_click", "click", "use_cdp"),
    ("browser_input", "type_text", "text"),
])
def test_agent_browser_interaction_caps_tool_timeout(iso_root, monkeypatch,
                                                    tool, fn, arg):
    """browser_click / browser_input 轻量工具超时：无 timeout → 默认 30s；remaining 更小按 remaining。"""
    captured = {}

    def _fake(*_a, **_kw):
        captured["timeout"] = _kw.get("timeout")
        return {"ok": True}

    monkeypatch.setattr(agent_service.browser_automation, fn, _fake)
    ctx = {"workflow_id": "wf", "run_id": "run", "step_no": 1}
    args = {"selector": "#a"}
    if arg == "use_cdp":
        args[arg] = False
    else:
        args[arg] = "x"
    agent_service._run_browser_tool(tool, args, 30000, None, "tab-1", ctx)
    assert captured["timeout"] == agent_service._BROWSER_TOOL_TIMEOUT_DEFAULT
    agent_service._run_browser_tool(tool, args, 5, None, "tab-1", ctx)
    assert captured["timeout"] == 5


def test_agent_browser_js_caps_tool_timeout(iso_root, monkeypatch):
    """browser_js 轻量工具超时：无 timeout → 默认 30s；remaining 更小按 remaining。"""
    captured = {}

    def _fake_eval(tab_id, script, timeout=30):
        captured["timeout"] = timeout
        return "ok"

    monkeypatch.setattr(agent_service.browser_automation, "eval_js", _fake_eval)
    ctx = {"workflow_id": "wf", "run_id": "run", "step_no": 1}
    out = agent_service._run_browser_tool(
        "browser_js", {"script": "1"}, 30000, None, "tab-1", ctx)
    assert out == {"result": "ok"}
    assert captured["timeout"] == agent_service._BROWSER_TOOL_TIMEOUT_DEFAULT
    agent_service._run_browser_tool(
        "browser_js", {"script": "1"}, 5, None, "tab-1", ctx)
    assert captured["timeout"] == 5


def test_agent_browser_open_caps_tool_timeout(iso_root, monkeypatch):
    """browser_open（navigate）重操作超时：固定 300s 上限；remaining 更小按 remaining。"""
    captured = {}
    monkeypatch.setattr(
        agent_service.browser_automation, "ensure_session",
        lambda tab_id, url="": {"tab_id": tab_id})

    def _fake_navigate(tab_id, url, timeout=30, cancel_event=None, **_kw):
        captured["timeout"] = timeout
        return {"url": url, "title": "t"}

    monkeypatch.setattr(agent_service.browser_automation, "navigate", _fake_navigate)
    ctx = {"workflow_id": "wf", "run_id": "run", "step_no": 1}
    out = agent_service._run_browser_tool(
        "browser_open", {"url": "https://x"}, 30000, None, "tab-1", ctx)
    assert out == {"url": "https://x", "title": "t"}
    assert captured["timeout"] == agent_service._BROWSER_HEAVY_TIMEOUT_MAX
    agent_service._run_browser_tool(
        "browser_open", {"url": "https://x"}, 5, None, "tab-1", ctx)
    assert captured["timeout"] == 5


def test_agent_browser_screenshot_caps_tool_timeout(iso_root, monkeypatch):
    """browser_screenshot（screenshot）重操作超时：固定 300s 上限；remaining 更小按 remaining。"""
    captured = {}

    def _fake_shot(tab_id, path, timeout=30, full_page=False, cancel_event=None):
        captured["timeout"] = timeout
        Path(path).write_bytes(b"\x89PNG")
        return {"path": path}

    monkeypatch.setattr(agent_service.browser_automation, "screenshot", _fake_shot)
    ctx = {"workflow_id": "wf", "run_id": "run", "step_no": 1}
    agent_service._run_browser_tool(
        "browser_screenshot", {"full_page": True}, 30000, None, "tab-1", ctx)
    assert captured["timeout"] == agent_service._BROWSER_HEAVY_TIMEOUT_MAX
    agent_service._run_browser_tool(
        "browser_screenshot", {"full_page": True}, 5, None, "tab-1", ctx)
    assert captured["timeout"] == 5


# ---- 子 Agent ----
@pytest.fixture
def subagent_root(tmp_path):
    """隔离子 Agent 配置目录。"""
    subagent_service.set_root(tmp_path)
    yield tmp_path
    subagent_service.set_root(_REPO_ROOT)


def _tool_call(call_id: str, name: str, arguments: dict) -> dict:
    args = json.dumps(arguments, ensure_ascii=False)
    return {"id": call_id, "type": "function",
            "function": {"name": name, "arguments": args}}


def _last_user(messages) -> str:
    for message in reversed(messages):
        if message.get("role") == "user":
            return str(message.get("content") or "")
    return ""


def test_build_tools_skips_missing_subagent(subagent_root):
    warnings: list = []
    entries = agent_service._build_tools(["subagent:nope"], warnings=warnings)
    assert entries == []
    assert any("nope" in text for text in warnings)


def test_build_tools_subagent_schema(subagent_root):
    subagent_service.save_subagent({
        "id": "demo", "name": "演示", "description": "负责做演示"})
    entry = agent_service._build_tools(["subagent:demo"])[0]
    assert entry["kind"] == "subagent"
    assert entry["subagent_id"] == "demo"
    fn = entry["schema"]["function"]
    assert fn["name"] == "subagent_demo"
    assert "负责做演示" in fn["description"]
    assert list(fn["parameters"]["properties"]) == ["task"]
    assert fn["parameters"]["required"] == ["task"]


def test_subagent_call_merges_usage_and_returns_summary(subagent_root):
    subagent_service.save_subagent({"id": "demo", "name": "演示", "max_steps": 2})
    rounds = {"parent": 0}

    def fake_chat(messages, **kwargs):
        if _last_user(messages) == "子任务：统计":
            return {"content": "子 Agent 结果", "tool_calls": [],
                    "message": {"role": "assistant", "content": "子 Agent 结果"},
                    "model": "child-model", "usage": _usage(4, 3)}
        rounds["parent"] += 1
        if rounds["parent"] == 1:
            call = _tool_call("c1", "subagent_demo", {"task": "子任务：统计"})
            return {"content": "", "tool_calls": [call],
                    "message": {"role": "assistant", "content": "",
                                "tool_calls": [call]},
                    "model": "parent-model", "usage": _usage(2, 1)}
        return {"content": "父 Agent 完成", "tool_calls": [],
                "message": {"role": "assistant", "content": "父 Agent 完成"},
                "model": "parent-model", "usage": _usage(1, 1)}

    out = agent_service.run_agent(
        {"prompt": "调度子 Agent", "model": "m", "tools": ["subagent:demo"],
         "max_steps": 4},
        chat_fn=fake_chat,
    )

    assert out["content"] == "父 Agent 完成"
    tool_steps = [s for s in out["steps"] if s["type"] == "tool"]
    assert len(tool_steps) == 1
    summary = json.loads(tool_steps[0]["result"])
    assert summary["content"] == "子 Agent 结果"
    assert summary["model"] == "child-model"
    assert summary["steps_count"] == 1
    assert "usage" not in summary
    assert out["usage"]["total_tokens"] == 3 + 7 + 2


def test_subagent_inherits_parent_tools_without_subagent(subagent_root):
    subagent_service.save_subagent({"id": "demo", "max_steps": 1})
    captured: dict = {}
    rounds = {"parent": 0}

    def fake_chat(messages, **kwargs):
        if _last_user(messages) == "任务":
            captured["child_tools"] = [
                t["function"]["name"] for t in (kwargs.get("tools") or [])]
            return {"content": "完成", "tool_calls": [],
                    "message": {"role": "assistant", "content": "完成"},
                    "model": "m", "usage": _usage(1, 1)}
        rounds["parent"] += 1
        if rounds["parent"] == 1:
            call = _tool_call("c1", "subagent_demo", {"task": "任务"})
            return {"content": "", "tool_calls": [call],
                    "message": {"role": "assistant", "content": "",
                                "tool_calls": [call]},
                    "model": "m", "usage": _usage(1, 1)}
        return {"content": "ok", "tool_calls": [],
                "message": {"role": "assistant", "content": "ok"},
                "model": "m", "usage": _usage(1, 1)}

    agent_service.run_agent(
        {"prompt": "p", "model": "m",
         "tools": ["builtin:read_file", "subagent:demo"], "max_steps": 3},
        chat_fn=fake_chat,
    )

    # 继承父级工具，但必须剔除 subagent: 以避免默认递归
    assert captured["child_tools"] == ["read_file"]


def test_subagent_custom_tools_replace_inheritance(subagent_root):
    subagent_service.save_subagent({
        "id": "demo", "max_steps": 1, "tools_mode": "custom",
        "tools": ["builtin:list_files"]})
    captured: dict = {}
    rounds = {"parent": 0}

    def fake_chat(messages, **kwargs):
        if _last_user(messages) == "任务":
            captured["child_tools"] = [
                t["function"]["name"] for t in (kwargs.get("tools") or [])]
            return {"content": "完成", "tool_calls": [],
                    "message": {"role": "assistant", "content": "完成"},
                    "model": "m", "usage": _usage(1, 1)}
        rounds["parent"] += 1
        if rounds["parent"] == 1:
            call = _tool_call("c1", "subagent_demo", {"task": "任务"})
            return {"content": "", "tool_calls": [call],
                    "message": {"role": "assistant", "content": "",
                                "tool_calls": [call]},
                    "model": "m", "usage": _usage(1, 1)}
        return {"content": "ok", "tool_calls": [],
                "message": {"role": "assistant", "content": "ok"},
                "model": "m", "usage": _usage(1, 1)}

    agent_service.run_agent(
        {"prompt": "p", "model": "m",
         "tools": ["builtin:read_file", "subagent:demo"], "max_steps": 3},
        chat_fn=fake_chat,
    )

    assert captured["child_tools"] == ["list_files"]


def test_subagent_node_override_and_prompt_append(subagent_root):
    subagent_service.save_subagent({
        "id": "demo", "model": "cfg-model", "prompt": "固定前缀"})
    captured: dict = {}
    rounds = {"parent": 0}

    def fake_chat(messages, **kwargs):
        if kwargs.get("model") == "override-model":
            captured["child_messages"] = [dict(m) for m in messages]
            return {"content": "完成", "tool_calls": [],
                    "message": {"role": "assistant", "content": "完成"},
                    "model": "override-model", "usage": _usage(1, 1)}
        rounds["parent"] += 1
        if rounds["parent"] == 1:
            call = _tool_call("c1", "subagent_demo", {"task": "做点事"})
            return {"content": "", "tool_calls": [call],
                    "message": {"role": "assistant", "content": "",
                                "tool_calls": [call]},
                    "model": "parent-model", "usage": _usage(1, 1)}
        return {"content": "ok", "tool_calls": [],
                "message": {"role": "assistant", "content": "ok"},
                "model": "parent-model", "usage": _usage(1, 1)}

    agent_service.run_agent(
        {"prompt": "p", "model": "parent-model", "tools": ["subagent:demo"],
         "max_steps": 3,
         "subagent_params": {"demo": {"model": "override-model",
                                      "prompt_append": "补充要求"}}},
        chat_fn=fake_chat,
    )

    user_text = _last_user(captured["child_messages"])
    assert user_text == "固定前缀\n\n做点事\n\n补充要求"


def test_subagent_generation_options_from_config(subagent_root):
    """子 Agent 的最大输入 / 最大输出 / 思考等级可独立配置，节点覆盖优先。"""
    subagent_service.save_subagent({
        "id": "demo", "max_steps": 1,
        "max_input_tokens": 20000, "max_tokens": 2048,
        "reasoning_effort": "medium",
    })
    captured: dict = {}
    rounds = {"parent": 0}

    def fake_chat(messages, **kwargs):
        if _last_user(messages) == "任务":
            captured.update(kwargs)
            return {"content": "完成", "tool_calls": [],
                    "message": {"role": "assistant", "content": "完成"},
                    "model": "m", "usage": _usage(1, 1)}
        rounds["parent"] += 1
        if rounds["parent"] == 1:
            call = _tool_call("c1", "subagent_demo", {"task": "任务"})
            return {"content": "", "tool_calls": [call],
                    "message": {"role": "assistant", "content": "",
                                "tool_calls": [call]},
                    "model": "m", "usage": _usage(1, 1)}
        return {"content": "ok", "tool_calls": [],
                "message": {"role": "assistant", "content": "ok"},
                "model": "m", "usage": _usage(1, 1)}

    agent_service.run_agent(
        {"prompt": "p", "model": "m", "tools": ["subagent:demo"], "max_steps": 3,
         "subagent_params": {"demo": {"max_input_tokens": 5000}}},
        chat_fn=fake_chat,
    )

    assert captured["max_input_tokens"] == 5000
    assert captured["max_tokens"] == 2048
    assert captured["reasoning_effort"] == "medium"


def test_subagent_depth_guard_becomes_observation(subagent_root):
    subagent_service.save_subagent({"id": "demo", "max_steps": 1})
    rounds = {"n": 0}

    def fake_chat(messages, **kwargs):
        rounds["n"] += 1
        if rounds["n"] == 1:
            call = _tool_call("c1", "subagent_demo", {"task": "x"})
            return {"content": "", "tool_calls": [call],
                    "message": {"role": "assistant", "content": "",
                                "tool_calls": [call]},
                    "model": "m", "usage": _usage(1, 1)}
        return {"content": "ok", "tool_calls": [],
                "message": {"role": "assistant", "content": "ok"},
                "model": "m", "usage": _usage(1, 1)}

    out = agent_service.run_agent(
        {"prompt": "p", "model": "m", "tools": ["subagent:demo"],
         "max_steps": 2},
        chat_fn=fake_chat, depth=agent_service._MAX_SUBAGENT_DEPTH,
    )

    errors = [s for s in out["steps"] if s["type"] == "tool" and s.get("error")]
    assert errors and "嵌套深度" in errors[0]["error"]


def test_subagent_cycle_guard_becomes_observation(subagent_root):
    subagent_service.save_subagent({"id": "demo", "max_steps": 1})
    rounds = {"n": 0}

    def fake_chat(messages, **kwargs):
        rounds["n"] += 1
        if rounds["n"] == 1:
            call = _tool_call("c1", "subagent_demo", {"task": "x"})
            return {"content": "", "tool_calls": [call],
                    "message": {"role": "assistant", "content": "",
                                "tool_calls": [call]},
                    "model": "m", "usage": _usage(1, 1)}
        return {"content": "ok", "tool_calls": [],
                "message": {"role": "assistant", "content": "ok"},
                "model": "m", "usage": _usage(1, 1)}

    out = agent_service.run_agent(
        {"prompt": "p", "model": "m", "tools": ["subagent:demo"],
         "max_steps": 2},
        chat_fn=fake_chat, stack=("demo",),
    )

    errors = [s for s in out["steps"] if s["type"] == "tool" and s.get("error")]
    assert errors and "循环调用" in errors[0]["error"]


def test_subagent_failure_becomes_observation(subagent_root):
    subagent_service.save_subagent({"id": "demo", "max_steps": 1})
    rounds = {"parent": 0}

    def fake_chat(messages, **kwargs):
        if _last_user(messages) == "失败任务":
            raise RuntimeError("子模型崩溃")
        rounds["parent"] += 1
        if rounds["parent"] == 1:
            call = _tool_call("c1", "subagent_demo", {"task": "失败任务"})
            return {"content": "", "tool_calls": [call],
                    "message": {"role": "assistant", "content": "",
                                "tool_calls": [call]},
                    "model": "m", "usage": _usage(1, 1)}
        return {"content": "父级兜底", "tool_calls": [],
                "message": {"role": "assistant", "content": "父级兜底"},
                "model": "m", "usage": _usage(1, 1)}

    out = agent_service.run_agent(
        {"prompt": "p", "model": "m", "tools": ["subagent:demo"],
         "max_steps": 3},
        chat_fn=fake_chat,
    )

    assert out["content"] == "父级兜底"
    errors = [s for s in out["steps"] if s["type"] == "tool" and s.get("error")]
    assert errors and "子模型崩溃" in errors[0]["error"]


def test_subagent_can_retry_after_failure(subagent_root):
    """子 Agent 一次失败后仍可再次调用（运行级失败黑名单已移除）。"""
    subagent_service.save_subagent({"id": "demo", "max_steps": 1})
    rounds = {"parent": 0}

    def fake_chat(messages, **kwargs):
        if _last_user(messages) == "第一次任务":
            raise RuntimeError("子模型偶发失败")
        if _last_user(messages) == "第二次任务":
            return {"content": "子 Agent 结果", "tool_calls": [],
                    "message": {"role": "assistant", "content": "子 Agent 结果"},
                    "model": "child-model", "usage": _usage(1, 1)}
        rounds["parent"] += 1
        if rounds["parent"] == 1:
            call = _tool_call("c1", "subagent_demo", {"task": "第一次任务"})
            return {"content": "", "tool_calls": [call],
                    "message": {"role": "assistant", "content": "",
                                "tool_calls": [call]},
                    "model": "m", "usage": _usage(1, 1)}
        if rounds["parent"] == 2:
            call = _tool_call("c2", "subagent_demo", {"task": "第二次任务"})
            return {"content": "", "tool_calls": [call],
                    "message": {"role": "assistant", "content": "",
                                "tool_calls": [call]},
                    "model": "m", "usage": _usage(1, 1)}
        return {"content": "父级完成", "tool_calls": [],
                "message": {"role": "assistant", "content": "父级完成"},
                "model": "m", "usage": _usage(1, 1)}

    out = agent_service.run_agent(
        {"prompt": "p", "model": "m", "tools": ["subagent:demo"], "max_steps": 5},
        chat_fn=fake_chat,
    )

    assert out["content"] == "父级完成"
    tool_steps = [s for s in out["steps"] if s["type"] == "tool"]
    assert len(tool_steps) == 2
    assert "子模型偶发失败" in (tool_steps[0].get("error") or "")
    assert "子 Agent 结果" in json.loads(tool_steps[1]["result"])["content"]



def test_builtin_tool_dispatch_and_workspace_hint(iso_root):
    rounds: list = []

    def fake_chat(messages, **kwargs):
        rounds.append((list(messages), kwargs.get("tools") or []))
        if len(rounds) == 1:
            name = kwargs["tools"][0]["function"]["name"]
            call = {"id": "b1", "type": "function",
                    "function": {"name": name,
                                 "arguments": json.dumps({"path": "out.txt",
                                                          "content": "ok"})}}
            return {"content": "", "tool_calls": [call],
                    "message": {"role": "assistant", "content": "", "tool_calls": [call]},
                    "model": "fake", "usage": _usage(1, 1), "finish_reason": "tool_calls"}
        return {"content": "完成", "tool_calls": [],
                "message": {"role": "assistant", "content": "完成"},
                "model": "fake", "usage": _usage(1, 1), "finish_reason": "stop"}

    out = agent_service.run_agent(
        {"prompt": "写文件", "tools": ["builtin:write_file"], "model": "m",
         "base_url": "https://fake/v1", "api_key": "sk",
         "workspace": str(iso_root / "ws")},
        chat_fn=fake_chat,
    )

    assert out["content"] == "完成"
    assert (iso_root / "ws" / "out.txt").read_text(encoding="utf-8") == "ok"
    assert rounds[0][0][0]["role"] == "system"
    assert "工作区根目录" in rounds[0][0][0]["content"]
    assert str(iso_root / "ws") in rounds[0][0][0]["content"]


def test_default_agent_workspace(iso_root):
    path = agent_service._agent_workspace({}, "wf-1", "node/1")
    assert path == iso_root / "data" / "workspaces" / "wf-1" / "node_1"
    assert path.is_dir()


def test_list_workspace_returns_files(iso_root):
    root = iso_root / "ws"
    (root / "sub").mkdir(parents=True)
    (root / "a.txt").write_text("hi", encoding="utf-8")
    out = agent_service.list_workspace(str(root))
    paths = [e["path"] for e in out["entries"]]
    assert "a.txt" in paths
    assert "sub" in paths
    with pytest.raises(agent_service.AgentError):
        agent_service.list_workspace(str(root / "missing"))


def test_read_workspace_file_text(iso_root):
    root = iso_root / "ws"
    (root / "sub").mkdir(parents=True)
    (root / "sub" / "note.txt").write_text("hello 世界", encoding="utf-8")

    out = agent_service.read_workspace_file(str(root), "sub/note.txt")

    assert out["binary"] is False
    assert out["content"] == "hello 世界"
    assert out["relative_path"] == "sub/note.txt"
    assert out["size"] == len("hello 世界".encode("utf-8"))
    assert out["truncated"] is False
    assert out["path"] == str((root / "sub" / "note.txt").resolve())


def test_read_workspace_file_truncated(iso_root):
    root = iso_root / "ws"
    root.mkdir(parents=True)
    (root / "big.txt").write_bytes(b"x" * 100)

    out = agent_service.read_workspace_file(str(root), "big.txt", max_bytes=10)

    assert out["content"] == "x" * 10
    assert out["truncated"] is True
    assert out["size"] == 100
    assert out["binary"] is False


def test_read_workspace_file_binary(iso_root):
    root = iso_root / "ws"
    root.mkdir(parents=True)
    (root / "blob.bin").write_bytes(b"abc\x00def")

    out = agent_service.read_workspace_file(str(root), "blob.bin")

    assert out["binary"] is True
    assert "content" not in out
    assert out["size"] == 7


def test_read_workspace_file_rejects_outside(iso_root):
    root = iso_root / "ws"
    root.mkdir(parents=True)
    (iso_root / "outside.txt").write_text("x", encoding="utf-8")

    with pytest.raises(agent_service.AgentError) as ei:
        agent_service.read_workspace_file(str(root), "../outside.txt")
    assert ei.value.code == "WORKSPACE_INVALID"


# 1×1 PNG 魔数头 + 占位体：预览通道只按扩展名分流，不解析像素
_FAKE_PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 8


def test_read_workspace_image_ok(iso_root):
    root = iso_root / "ws"
    (root / "sub").mkdir(parents=True)
    (root / "sub" / "shot.png").write_bytes(_FAKE_PNG)

    out = agent_service.read_workspace_image(str(root), "sub/shot.png")

    assert out["mime"] == "image/png"
    assert out["size"] == len(_FAKE_PNG)
    assert out["relative_path"] == "sub/shot.png"
    import base64 as b64
    assert b64.b64decode(out["data"]) == _FAKE_PNG


def test_read_workspace_image_uppercase_ext(iso_root):
    root = iso_root / "ws"
    root.mkdir(parents=True)
    (root / "photo.JPG").write_bytes(b"\xff\xd8\xff\xe0fake")

    out = agent_service.read_workspace_image(str(root), "photo.JPG")
    assert out["mime"] == "image/jpeg"


def test_read_workspace_image_rejects_non_image(iso_root):
    root = iso_root / "ws"
    root.mkdir(parents=True)
    (root / "a.txt").write_text("x", encoding="utf-8")
    # svg 走文本通道：img 标签渲染 svg 有脚本注入面，图片通道必须拒绝
    (root / "a.svg").write_text("<svg><script>1</script></svg>", encoding="utf-8")

    with pytest.raises(agent_service.AgentError) as ei:
        agent_service.read_workspace_image(str(root), "a.txt")
    assert ei.value.code == "WORKSPACE_IMAGE_TYPE"
    with pytest.raises(agent_service.AgentError) as ei2:
        agent_service.read_workspace_image(str(root), "a.svg")
    assert ei2.value.code == "WORKSPACE_IMAGE_TYPE"


def test_read_workspace_image_too_large(iso_root):
    root = iso_root / "ws"
    root.mkdir(parents=True)
    (root / "big.png").write_bytes(b"\x00" * 10)

    with pytest.raises(agent_service.AgentError) as ei:
        agent_service.read_workspace_image(str(root), "big.png", max_bytes=4)
    assert ei.value.code == "WORKSPACE_TOO_LARGE"


def test_read_workspace_image_rejects_outside(iso_root):
    root = iso_root / "ws"
    root.mkdir(parents=True)
    (iso_root / "outside.png").write_bytes(_FAKE_PNG)

    with pytest.raises(agent_service.AgentError) as ei:
        agent_service.read_workspace_image(str(root), "../outside.png")
    assert ei.value.code == "WORKSPACE_INVALID"


# ---- 内置工具 pick_file：弹原生对话框由用户选本地文件（对话框本身用 mock 替身） ----

def test_builtin_pick_file_cancelled(monkeypatch, iso_root):
    monkeypatch.setattr(dialog_service, "pick_file", lambda **kw: "")

    out = agent_service._builtin_pick_file({"title": "选个文件"}, iso_root / "ws")
    assert out["selected"] is False
    assert "取消" in out["message"]


def test_builtin_pick_file_text(iso_root, monkeypatch):
    root = iso_root / "ws"
    root.mkdir(parents=True)
    (root / "note.txt").write_text("第一行\n第二行", encoding="utf-8")
    monkeypatch.setattr(dialog_service, "pick_file",
                        lambda **kw: str(root / "note.txt"))

    out = agent_service._builtin_pick_file({}, root)

    assert out["selected"] is True
    assert out["kind"] == "text"
    # write_text 在 Windows 上把 \n 落成 \r\n：按行归一化后比对
    assert out["content"].replace("\r\n", "\n") == "第一行\n第二行"
    assert out["truncated"] is False
    assert out["size"] == (root / "note.txt").stat().st_size


def test_builtin_pick_file_image_kind(monkeypatch, iso_root):
    """图片只回路径 + kind 标记；视觉压缩在 _tool_observation_content 环节做。"""
    root = iso_root / "ws"
    root.mkdir(parents=True)
    (root / "shot.png").write_bytes(_FAKE_PNG)
    monkeypatch.setattr(dialog_service, "pick_file",
                        lambda **kw: str(root / "shot.png"))

    out = agent_service._builtin_pick_file({}, root)
    assert out["kind"] == "image"
    assert "content" not in out
    assert out["size"] == len(_FAKE_PNG)


def test_builtin_pick_file_binary_unknown_ext(iso_root, monkeypatch):
    root = iso_root / "ws"
    root.mkdir(parents=True)
    (root / "blob.dat").write_bytes(b"\x00\x01\x02\x03" * 8)
    monkeypatch.setattr(dialog_service, "pick_file",
                        lambda **kw: str(root / "blob.dat"))

    out = agent_service._builtin_pick_file({}, root)
    assert out["kind"] == "binary"
    assert "content" not in out


def test_builtin_pick_file_registry_has_schema(iso_root, monkeypatch):
    spec = agent_service._BUILTIN_TOOLS["pick_file"]
    assert "title" in spec["properties"]
    assert spec["required"] == []
    # 执行分支已接线：pick_file 走 _builtin_pick_file（未知内置工具名仍抛错兜底）
    monkeypatch.setattr(dialog_service, "pick_file", lambda **kw: "")
    entry = {"kind": "builtin", "builtin": "pick_file", "name": "pick_file"}
    out = agent_service._run_builtin_tool(entry, {}, 5.0, None, iso_root)
    assert out["selected"] is False
    with pytest.raises(RuntimeError, match="未知内置工具"):
        agent_service._run_builtin_tool({"builtin": "no_such_tool"}, {}, 5.0,
                                         None, iso_root)


def test_skill_summary_injected_into_system_prompt(iso_root):
    """Skill 只注入概要（名称 / id / 描述），正文留给 skill_load 按需加载。"""
    skill_service.save_skill({
        "id": "review",
        "name": "审查规范",
        "description": "用于代码审查",
        "body": "# 审查\n\n检查边界条件。",
        "create": True,
    })
    captured: dict = {}

    def fake_chat(messages, **kwargs):
        captured["messages"] = list(messages)
        captured["tools"] = kwargs.get("tools") or []
        return {"content": "ok", "tool_calls": [],
                "message": {"role": "assistant", "content": "ok"},
                "model": "fake", "usage": _usage(1, 1), "finish_reason": "stop"}

    agent_service.run_agent(
        {"prompt": "审查", "system_prompt": "你是助手", "skills": ["review"],
         "model": "m", "base_url": "https://fake/v1", "api_key": "sk"},
        chat_fn=fake_chat,
    )

    system = captured["messages"][0]
    assert system["role"] == "system"
    assert "你是助手" in system["content"]
    assert "已启用技能" in system["content"]
    assert "审查规范（id: review）" in system["content"]
    assert "用于代码审查" in system["content"]
    assert "检查边界条件" not in system["content"]
    assert [t["function"]["name"] for t in captured["tools"]] == ["skill_load"]


def test_skill_load_tool_returns_body(iso_root):
    """模型调用 skill_load 后，正文作为工具结果返回并进入下一轮上下文。"""
    skill_service.save_skill({
        "id": "review",
        "name": "审查规范",
        "description": "用于代码审查",
        "body": "# 审查\n\n检查边界条件。",
        "create": True,
    })
    rounds: list = []

    def fake_chat(messages, **kwargs):
        rounds.append(list(messages))
        if len(rounds) == 1:
            return {
                "content": "", "tool_calls": [{
                    "id": "c1", "type": "function",
                    "function": {"name": "skill_load",
                                 "arguments": json.dumps({"id": "review"})},
                }],
                "message": {"role": "assistant", "content": ""},
                "model": "fake", "usage": _usage(1, 1),
                "finish_reason": "tool_calls",
            }
        return {"content": "完成", "tool_calls": [],
                "message": {"role": "assistant", "content": "完成"},
                "model": "fake", "usage": _usage(1, 1), "finish_reason": "stop"}

    out = agent_service.run_agent(
        {"prompt": "审查", "skills": ["review"], "model": "m",
         "base_url": "https://fake/v1", "api_key": "sk"},
        chat_fn=fake_chat,
    )

    tool_message = rounds[1][-1]
    assert tool_message["role"] == "tool"
    assert "检查边界条件" in tool_message["content"]
    assert out["content"] == "完成"


def test_skill_load_rejects_unmounted(iso_root):
    with pytest.raises(RuntimeError):
        agent_service._run_skill_tool({"ids": ["review"]}, {"id": "other"})


def test_missing_skill_raises(iso_root):
    with pytest.raises(agent_service.AgentError) as exc:
        agent_service.run_agent(
            {"prompt": "审查", "skills": ["missing"], "model": "m",
             "base_url": "https://fake/v1", "api_key": "sk"},
            chat_fn=lambda messages, **kwargs: {},
        )
    assert exc.value.code == "SKILL_NOT_FOUND"


# ---- 无进展 / 重复动作 / browser_js 包装 / 子 Agent 超时 ----

def test_wrap_browser_script_wraps_top_level_return():
    wrapped = agent_service._wrap_browser_script(
        "const items = document.querySelectorAll('li');\nreturn items.length;")
    assert wrapped.startswith("(() => {")
    assert wrapped.rstrip().endswith("})()")
    assert "return items.length;" in wrapped


def test_wrap_browser_script_keeps_expression_and_iife():
    assert agent_service._wrap_browser_script("document.title") == "document.title"
    iife = "(() => { return document.title; })()"
    assert agent_service._wrap_browser_script(iife) == iife


def test_browser_unproductive_results_do_not_abort():
    """浏览器连续读取空结果不再按次数中止（AGENT_NO_PROGRESS 已移除）。"""
    rounds = {"n": 0}

    def fake_chat(messages, **kwargs):
        rounds["n"] += 1
        if rounds["n"] <= 12:
            return {
                "content": "",
                "tool_calls": [{
                    "id": f"c{rounds['n']}",
                    "function": {"name": "browser_extract",
                                 "arguments": "{\"selector\": \"body\"}"},
                }],
                "message": {"role": "assistant", "content": ""},
                "usage": {},
            }
        return {"content": "完成", "tool_calls": [],
                "message": {"role": "assistant", "content": "完成"}, "usage": {}}

    def fake_tool(name, args, timeout):
        return {"value": ""}  # 连续空结果

    out = agent_service.run_agent(
        {"prompt": "读取页面", "model": "m", "base_url": "https://fake.example/v1",
         "api_key": "sk", "tools": ["browser:browser_extract"], "max_steps": 15},
        chat_fn=fake_chat, tool_runner=fake_tool,
    )
    assert out["content"] == "完成"
    assert len([s for s in out["steps"] if s["type"] == "tool"]) == 12


def test_browser_consecutive_failures_do_not_abort():
    """浏览器工具连续抛异常不再按次数中止。"""
    rounds = {"n": 0}

    def fake_chat(messages, **kwargs):
        rounds["n"] += 1
        if rounds["n"] <= 12:
            return {
                "content": "",
                "tool_calls": [{
                    "id": f"c{rounds['n']}",
                    "function": {"name": "browser_click",
                                 "arguments": "{\"selector\": \".next\"}"},
                }],
                "message": {"role": "assistant", "content": ""},
                "usage": {},
            }
        return {"content": "完成", "tool_calls": [],
                "message": {"role": "assistant", "content": "完成"}, "usage": {}}

    def fake_tool(name, args, timeout):
        raise RuntimeError("ELEMENT_TIMEOUT")

    out = agent_service.run_agent(
        {"prompt": "翻页", "model": "m", "base_url": "https://fake.example/v1",
         "api_key": "sk", "tools": ["browser:browser_click"], "max_steps": 15},
        chat_fn=fake_chat, tool_runner=fake_tool,
    )
    assert out["content"] == "完成"
    tool_steps = [s for s in out["steps"] if s["type"] == "tool"]
    assert len(tool_steps) == 12
    assert all("ELEMENT_TIMEOUT" in (s.get("error") or "") for s in tool_steps)


# ---- http_request 代理（Agent 级 proxy_spec + per-call 覆盖） ----

def test_http_request_schema_has_proxy_prop():
    props = agent_service._BUILTIN_TOOLS["http_request"]["properties"]
    assert "proxy" in props
    assert props["proxy"]["type"] == "string"


def test_proxy_tool_removed_from_builtin_registry():
    """代理改为 PAC 全局方案后，builtin:proxy 伪工具已移除。"""
    assert "proxy" not in agent_service._BUILTIN_TOOLS


def test_build_tools_ignores_legacy_proxy_tool():
    """旧配置里的 builtin:proxy 不再报错（兼容），且不进模型工具集。"""
    entries = agent_service._build_tools(["builtin:http_request", "builtin:proxy"])
    builtins = [e.get("builtin") for e in entries]
    assert "proxy" not in builtins
    assert "http_request" in builtins


def test_global_proxy_spec_follows_settings(monkeypatch):
    """http_request 的默认代理来自通用设置（不再依赖 Agent 勾选）。"""
    import bridge.settings_service as ss
    monkeypatch.setattr(ss, "proxy_spec", lambda: None)
    assert agent_service._global_proxy_spec() is None
    monkeypatch.setattr(
        ss, "proxy_spec",
        lambda: {"protocol": "http", "host": "1.2.3.4", "port": 7890,
                 "username": "", "password": ""})
    spec = agent_service._global_proxy_spec()
    assert spec and spec["host"] == "1.2.3.4" and spec["port"] == 7890


def test_resolve_http_proxy_per_call_wins():
    """per-call 显式 proxy 优先于 Agent 级 spec。"""
    spec = {"protocol": "http", "host": "9.9.9.9", "port": 8080}
    assert agent_service._resolve_http_proxy(
        {"proxy": "http://127.0.0.1:7890"}, spec) == ("http", "http://127.0.0.1:7890")
    # 裸 host:port 自动补 http 协议
    assert agent_service._resolve_http_proxy(
        {"proxy": "127.0.0.1:7890"}, None) == ("http", "http://127.0.0.1:7890")


def test_resolve_http_proxy_per_call_empty_suppresses():
    """per-call 传 '' → 强制直连（屏蔽 Agent 级 spec）。"""
    spec = {"protocol": "http", "host": "9.9.9.9", "port": 8080}
    assert agent_service._resolve_http_proxy({"proxy": ""}, spec) is None


def test_resolve_http_proxy_per_call_socks5():
    out = agent_service._resolve_http_proxy(
        {"proxy": "socks5://10.0.0.5:1080"}, None)
    assert out[0] == "socks5"
    assert out[1]["host"] == "10.0.0.5" and out[1]["port"] == 1080


def test_resolve_http_proxy_falls_back_to_agent_spec():
    http_spec = {"protocol": "http", "host": "1.2.3.4", "port": 7890}
    assert agent_service._resolve_http_proxy({}, http_spec) == \
        ("http", "http://1.2.3.4:7890")
    socks_spec = {"protocol": "socks5", "host": "10.0.0.5", "port": 1080,
                  "username": "", "password": ""}
    out = agent_service._resolve_http_proxy({}, socks_spec)
    assert out[0] == "socks5" and out[1]["host"] == "10.0.0.5"


def test_resolve_http_proxy_none_direct():
    assert agent_service._resolve_http_proxy({}, None) is None


def test_resolve_http_proxy_empty_domains_all_direct():
    """未填 domains → 全部直连（含国外域名）。"""
    spec = {"protocol": "http", "host": "1.2.3.4", "port": 7890,
            "domains": []}
    assert agent_service._resolve_http_proxy(
        {"url": "https://www.baidu.com.cn/a"}, spec) is None
    assert agent_service._resolve_http_proxy(
        {"url": "https://www.google.com/"}, spec) is None


def test_resolve_http_proxy_only_listed_domains():
    """仅命中 domains 走代理，其余直连。"""
    spec = {"protocol": "http", "host": "1.2.3.4", "port": 7890,
            "domains": ["*.google.com"]}
    assert agent_service._resolve_http_proxy(
        {"url": "https://www.google.com/"}, spec) == ("http", "http://1.2.3.4:7890")
    assert agent_service._resolve_http_proxy(
        {"url": "https://www.baidu.com/"}, spec) is None


def test_proxy_request_input_validation():
    """缺 host / 非法端口 / 缺目标 → bad_input（不触网）。"""
    r = agent_service.test_proxy_request({"host": "", "port": 7890}, "https://x")
    assert r["ok"] is False and r["error_kind"] == "bad_input"
    r = agent_service.test_proxy_request({"host": "1.2.3.4", "port": 99999}, "https://x")
    assert r["error_kind"] == "bad_input"
    r = agent_service.test_proxy_request({"host": "1.2.3.4", "port": 0}, "https://x")
    assert r["error_kind"] == "bad_input"
    r = agent_service.test_proxy_request({"host": "1.2.3.4", "port": 7890}, "")
    assert r["error_kind"] == "bad_input"


def test_classify_proxy_error():
    assert agent_service._classify_proxy_error("Connection refused") == "refused"
    assert agent_service._classify_proxy_error("The operation timed out") == "timeout"
    assert agent_service._classify_proxy_error("[Errno -2] Name or service not known") == "dns"
    assert agent_service._classify_proxy_error("Network is unreachable") == "unreachable"
    assert agent_service._classify_proxy_error("weird") == "error"


def test_clamp_subagent_timeout_caps_and_bounds():
    limit = agent_service._SUBAGENT_TIMEOUT_MAX
    # 配置 3000s → 被单次上限截断
    assert agent_service._clamp_subagent_timeout(10000, 3000) == limit
    # 父级剩余时间更小 → 取父级剩余时间
    assert agent_service._clamp_subagent_timeout(120, 3000) == 120
    # 配置缺省 → 跟随父级剩余时间（且不超过上限）
    assert agent_service._clamp_subagent_timeout(50, None) == 50


def test_repeat_detection_ignores_result_changes():
    """同参不同果（如 browser_js 翻页每次拿到不同页内容）不会被中止。"""
    rounds = {"n": 0}
    results = {"n": 0}

    def fake_chat(messages, **kwargs):
        rounds["n"] += 1
        if rounds["n"] <= 8:
            return {
                "content": "",
                "tool_calls": [{
                    "id": f"c{rounds['n']}",
                    "function": {"name": "read_file",
                                 "arguments": "{\"path\": \"a.txt\"}"},
                }],
                "message": {"role": "assistant", "content": ""},
                "usage": {},
            }
        return {"content": "完成", "tool_calls": [],
                "message": {"role": "assistant", "content": "完成"}, "usage": {}}

    def fake_tool(name, args, timeout):
        results["n"] += 1
        return {"ok": True, "page": results["n"]}  # 每次结果都不同

    out = agent_service.run_agent(
        {"prompt": "翻页读取", "model": "m", "base_url": "https://fake.example/v1",
         "api_key": "sk", "tools": ["builtin:read_file"], "max_steps": 12},
        chat_fn=fake_chat, tool_runner=fake_tool,
    )
    # 8 次同参不同果调用后正常收尾，未被 AGENT_LOOP_DETECTED 中止
    assert out["content"] == "完成"
    assert len([s for s in out["steps"] if s["type"] == "tool"]) == 8


def test_repeated_browser_click_same_args_same_result_not_aborted():
    """同参同果的重复工具调用（如连续点击翻页返回恒定 {"ok": True}）不再因次数被中止。"""
    rounds = {"n": 0}

    def fake_chat(messages, **kwargs):
        rounds["n"] += 1
        if rounds["n"] <= 8:
            return {
                "content": "",
                "tool_calls": [{
                    "id": f"c{rounds['n']}",
                    "function": {"name": "browser_click",
                                 "arguments": "{\"selector\": \".next-page\"}"},
                }],
                "message": {"role": "assistant", "content": ""},
                "usage": {},
            }
        return {"content": "完成", "tool_calls": [],
                "message": {"role": "assistant", "content": "完成"}, "usage": {}}

    def fake_tool(name, args, timeout):
        return {"ok": True}  # browser_click 成功结果恒定

    out = agent_service.run_agent(
        {"prompt": "连续翻页", "model": "m", "base_url": "https://fake.example/v1",
         "api_key": "sk", "tools": ["browser:browser_click"], "max_steps": 12},
        chat_fn=fake_chat, tool_runner=fake_tool,
    )
    # 8 次同参同果调用后正常收尾，未被次数检测中止
    assert out["content"] == "完成"
    assert len([s for s in out["steps"] if s["type"] == "tool"]) == 8


def test_browser_wait_exempt_from_repeat_detection():
    """browser_wait 同参同果 6+ 次不会被中止。"""
    rounds = {"n": 0}

    def fake_chat(messages, **kwargs):
        rounds["n"] += 1
        if rounds["n"] <= 8:
            return {
                "content": "",
                "tool_calls": [{
                    "id": f"c{rounds['n']}",
                    "function": {"name": "browser_wait",
                                 "arguments": "{\"selector\": \".content\"}"},
                }],
                "message": {"role": "assistant", "content": ""},
                "usage": {},
            }
        return {"content": "确认完成", "message": {"role": "assistant", "content": "确认完成"},
                "usage": {}}

    def fake_tool(name, args, timeout):
        # browser_wait 总是返回相同结果（页面静止）
        return {"found": True, "selector": ".content", "timeout": 30.0,
                "url": "https://example.com", "title": "Test", "readyState": "complete"}

    out = agent_service.run_agent(
        {"prompt": "确认页面加载", "model": "m", "base_url": "https://fake.example/v1",
         "api_key": "sk", "tools": ["browser:browser_wait"], "max_steps": 12},
        chat_fn=fake_chat, tool_runner=fake_tool,
    )
    # 8 次相同 browser_wait 调用后正常收尾，未被次数检测中止
    assert out["content"] == "确认完成"
    assert len([s for s in out["steps"] if s["type"] == "tool"]) == 8



# ---------------------------------------------------------------- agentref: 全局 Agent 引用
def _agentref_get_agent(aid: str) -> dict:
    if aid == "writer":
        return {"id": "writer", "name": "写作 Agent", "description": "负责写文档"}
    raise agent_profile_service.AgentProfileError(
        "AGENT_NOT_FOUND", f"Agent 不存在：{aid}")


def test_build_tools_agentref_entry(subagent_root, monkeypatch):
    monkeypatch.setattr(agent_profile_service, "get_agent", _agentref_get_agent)
    warnings: list = []
    entries = agent_service._build_tools(
        ["agentref:writer", "agentref:ghost"], warnings=warnings)
    entry = entries[0]
    assert entry["kind"] == "subagent"
    assert entry["agent_ref"] is True
    assert entry["subagent_id"] == "writer"
    assert entry["config"]["id"] == "writer"
    fn = entry["schema"]["function"]
    assert fn["name"] == "subagent_writer"
    assert "负责写文档" in fn["description"]
    assert "全局 Agent" in fn["description"]
    assert list(fn["parameters"]["properties"]) == ["task"]
    assert fn["parameters"]["required"] == ["task"]
    assert any("ghost" in text for text in warnings)


def test_build_tools_agentref_empty_id(subagent_root, monkeypatch):
    monkeypatch.setattr(agent_profile_service, "get_agent", _agentref_get_agent)
    with pytest.raises(agent_service.AgentError) as ei:
        agent_service._build_tools(["agentref:  "])
    assert ei.value.code == "NODE_AGENT_TOOL_INVALID"


def test_build_tools_unknown_format_mentions_agentref(subagent_root, monkeypatch):
    monkeypatch.setattr(agent_profile_service, "get_agent", _agentref_get_agent)
    with pytest.raises(agent_service.AgentError) as ei:
        agent_service._build_tools(["wat:oops"])
    assert "agentref:" in ei.value.message


def _agentref_chat_fake(monkeypatch, captured: dict,
                        result: dict | None = None, error=None) -> None:
    def fake_chat(aid, message, session_id="", **kwargs):
        captured["aid"] = aid
        captured["message"] = message
        captured["session_id"] = session_id
        captured["options"] = kwargs.get("options")
        captured["cancel_event"] = kwargs.get("cancel_event")
        captured["event_sink"] = kwargs.get("event_sink")
        if error is not None:
            raise error
        if result is not None:
            return result
        return {"reply": "子回复", "model": "child-model", "session_id": "main",
                "steps": [{"type": "model", "content": "子回复"}],
                "usage": {"prompt_tokens": 5, "completion_tokens": 5,
                          "total_tokens": 10},
                "truncated": False, "warnings": [], "cancelled": False}
    monkeypatch.setattr(agent_chat_service, "chat", fake_chat)


def test_agentref_call_params_and_summary(subagent_root, monkeypatch):
    monkeypatch.setattr(agent_profile_service, "get_agent", _agentref_get_agent)
    sink = object()
    cancel = threading.Event()
    captured: dict = {}
    _agentref_chat_fake(monkeypatch, captured)

    rounds = {"parent": 0}

    def fake_chat(messages, **kwargs):
        rounds["parent"] += 1
        if rounds["parent"] == 1:
            call = _tool_call("c1", "subagent_writer", {"task": "写报告"})
            return {"content": "", "tool_calls": [call],
                    "message": {"role": "assistant", "content": "",
                                "tool_calls": [call]},
                    "model": "parent-model", "usage": _usage(2, 1)}
        return {"content": "父完成", "tool_calls": [],
                "message": {"role": "assistant", "content": "父完成"},
                "model": "parent-model", "usage": _usage(1, 1)}

    out = agent_service.run_agent(
        {"prompt": "调度全局 Agent", "model": "m",
         "tools": ["agentref:writer"], "max_steps": 3},
        chat_fn=fake_chat,
        cancel_event=cancel, agent_chat_sink=sink,
    )

    assert captured["aid"] == "writer"
    assert captured["message"] == "写报告"
    assert captured["session_id"] == ""
    assert captured["options"] == {"mode": "auto", "unattended": True}
    assert captured["cancel_event"] is cancel
    assert captured["event_sink"] is sink
    assert "timeout" not in captured

    assert out["content"] == "父完成"
    tool_steps = [s for s in out["steps"] if s["type"] == "tool"]
    summary = json.loads(tool_steps[0]["result"])
    assert summary["content"] == "子回复"
    assert summary["model"] == "child-model"
    assert summary["agent_id"] == "writer"
    assert summary["session_id"] == "main"
    assert summary["steps_count"] == 1
    assert "usage" not in summary
    assert out["usage"]["total_tokens"] == 3 + 2 + 10


def test_agentref_self_reference_becomes_observation(subagent_root, monkeypatch):
    monkeypatch.setattr(agent_profile_service, "get_agent", _agentref_get_agent)
    captured: dict = {}
    _agentref_chat_fake(monkeypatch, captured, error=RuntimeError("不应调用 chat"))

    def fake_chat(messages, **kwargs):
        call = _tool_call("c1", "subagent_writer", {"task": "x"})
        return {"content": "", "tool_calls": [call],
                "message": {"role": "assistant", "content": "",
                            "tool_calls": [call]},
                "model": "m", "usage": _usage(1, 1)}

    out = agent_service.run_agent(
        {"prompt": "p", "model": "m", "tools": ["agentref:writer"],
         "max_steps": 2},
        chat_fn=fake_chat, agent_id="writer",
    )

    errors = [s for s in out["steps"] if s["type"] == "tool" and s.get("error")]
    assert errors and "循环调用" in errors[0]["error"]


def test_agentref_stack_cycle_becomes_observation(subagent_root, monkeypatch):
    monkeypatch.setattr(agent_profile_service, "get_agent", _agentref_get_agent)
    captured: dict = {}
    _agentref_chat_fake(monkeypatch, captured, error=RuntimeError("不应调用 chat"))

    def fake_chat(messages, **kwargs):
        call = _tool_call("c1", "subagent_writer", {"task": "x"})
        return {"content": "", "tool_calls": [call],
                "message": {"role": "assistant", "content": "",
                            "tool_calls": [call]},
                "model": "m", "usage": _usage(1, 1)}

    out = agent_service.run_agent(
        {"prompt": "p", "model": "m", "tools": ["agentref:writer"],
         "max_steps": 2},
        chat_fn=fake_chat, stack=("agentref:writer",),
    )

    errors = [s for s in out["steps"] if s["type"] == "tool" and s.get("error")]
    assert errors and "循环调用" in errors[0]["error"]


def test_agentref_depth_guard_becomes_observation(subagent_root, monkeypatch):
    monkeypatch.setattr(agent_profile_service, "get_agent", _agentref_get_agent)
    captured: dict = {}
    _agentref_chat_fake(monkeypatch, captured, error=RuntimeError("不应调用 chat"))

    def fake_chat(messages, **kwargs):
        call = _tool_call("c1", "subagent_writer", {"task": "x"})
        return {"content": "", "tool_calls": [call],
                "message": {"role": "assistant", "content": "",
                            "tool_calls": [call]},
                "model": "m", "usage": _usage(1, 1)}

    out = agent_service.run_agent(
        {"prompt": "p", "model": "m", "tools": ["agentref:writer"],
         "max_steps": 2},
        chat_fn=fake_chat, depth=agent_service._MAX_SUBAGENT_DEPTH,
    )

    errors = [s for s in out["steps"] if s["type"] == "tool" and s.get("error")]
    assert errors and "嵌套深度" in errors[0]["error"]


def test_agentref_cancelled_result_propagates(subagent_root, monkeypatch):
    monkeypatch.setattr(agent_profile_service, "get_agent", _agentref_get_agent)
    captured: dict = {}
    _agentref_chat_fake(monkeypatch, captured, result={
        "reply": "", "model": "", "session_id": "main", "steps": [],
        "usage": {}, "truncated": False, "warnings": ["对话已停止"],
        "cancelled": True})

    def fake_chat(messages, **kwargs):
        call = _tool_call("c1", "subagent_writer", {"task": "x"})
        return {"content": "", "tool_calls": [call],
                "message": {"role": "assistant", "content": "",
                            "tool_calls": [call]},
                "model": "m", "usage": _usage(1, 1)}

    with pytest.raises(agent_service.AgentError) as ei:
        agent_service.run_agent(
            {"prompt": "p", "model": "m", "tools": ["agentref:writer"],
             "max_steps": 2},
            chat_fn=fake_chat,
        )
    assert ei.value.code == "NODE_CANCELLED"


def test_agentref_session_busy_becomes_observation(subagent_root, monkeypatch):
    monkeypatch.setattr(agent_profile_service, "get_agent", _agentref_get_agent)
    busy = agent_chat_service.AgentChatError(
        "AGENT_CHAT_SESSION_BUSY", "该会话正在运行，请等待或稍后重试")
    captured: dict = {}
    _agentref_chat_fake(monkeypatch, captured, error=busy)

    rounds = {"parent": 0}

    def fake_chat(messages, **kwargs):
        rounds["parent"] += 1
        if rounds["parent"] == 1:
            call = _tool_call("c1", "subagent_writer", {"task": "x"})
            return {"content": "", "tool_calls": [call],
                    "message": {"role": "assistant", "content": "",
                                "tool_calls": [call]},
                    "model": "m", "usage": _usage(1, 1)}
        return {"content": "父兜底", "tool_calls": [],
                "message": {"role": "assistant", "content": "父兜底"},
                "model": "m", "usage": _usage(1, 1)}

    out = agent_service.run_agent(
        {"prompt": "p", "model": "m", "tools": ["agentref:writer"],
         "max_steps": 3},
        chat_fn=fake_chat,
    )

    assert out["content"] == "父兜底"
    errors = [s for s in out["steps"] if s["type"] == "tool" and s.get("error")]
    assert errors and "该会话正在运行" in errors[0]["error"]


def test_subagent_inherits_parent_tools_without_agentref(
        subagent_root, monkeypatch):
    """普通子 Agent 继承父级工具时，同时剔除 subagent: 与 agentref: 前缀。"""
    monkeypatch.setattr(agent_profile_service, "get_agent", _agentref_get_agent)
    subagent_service.save_subagent({"id": "demo", "max_steps": 1})
    captured: dict = {}
    rounds = {"parent": 0}

    def fake_chat(messages, **kwargs):
        if _last_user(messages) == "任务":
            captured["child_tools"] = [
                t["function"]["name"] for t in (kwargs.get("tools") or [])]
            return {"content": "完成", "tool_calls": [],
                    "message": {"role": "assistant", "content": "完成"},
                    "model": "m", "usage": _usage(1, 1)}
        rounds["parent"] += 1
        if rounds["parent"] == 1:
            call = _tool_call("c1", "subagent_demo", {"task": "任务"})
            return {"content": "", "tool_calls": [call],
                    "message": {"role": "assistant", "content": "",
                                "tool_calls": [call]},
                    "model": "m", "usage": _usage(1, 1)}
        return {"content": "ok", "tool_calls": [],
                "message": {"role": "assistant", "content": "ok"},
                "model": "m", "usage": _usage(1, 1)}

    agent_service.run_agent(
        {"prompt": "p", "model": "m",
         "tools": ["builtin:read_file", "subagent:demo", "agentref:writer"],
         "max_steps": 3},
        chat_fn=fake_chat,
    )

    assert captured["child_tools"] == ["read_file"]


def test_subagent_bound_to_global_agent_becomes_agentref(subagent_root, monkeypatch):
    """子 Agent 库条目绑定全局 Agent（ref_agent）：解析成 agentref 执行条目。"""
    monkeypatch.setattr(agent_profile_service, "get_agent", _agentref_get_agent)
    subagent_service.save_subagent({"id": "bound", "ref_agent": "writer"})
    entry = agent_service._build_tools(["subagent:bound"])[0]
    assert entry["agent_ref"] is True
    assert entry["subagent_id"] == "writer"
    assert entry["config"]["id"] == "bound"
    assert entry["config"]["ref_agent"] == "writer"
    fn = entry["schema"]["function"]
    assert fn["name"] == "subagent_bound"
    assert "全局 Agent" in fn["description"]
    assert list(fn["parameters"]["properties"]) == ["task"]


def test_subagent_bound_missing_global_agent_warns(subagent_root, monkeypatch):
    monkeypatch.setattr(agent_profile_service, "get_agent", _agentref_get_agent)
    subagent_service.save_subagent({"id": "ghostbound", "ref_agent": "ghost"})
    warnings: list = []
    entries = agent_service._build_tools(["subagent:ghostbound"], warnings=warnings)
    assert entries == []
    assert any("ghost" in text for text in warnings)


# ---------------------------- 模型调用瞬态重试 ----------------------------

def test_llm_transient_error_retries_then_succeeds(monkeypatch):
    """LLM_NETWORK_ERROR 瞬态错：自动重试后成功，发出 model_retry 事件。"""
    monkeypatch.setattr(agent_service, "_LLM_RETRY_WAITS", (0.01, 0.01, 0.01))
    calls: list = []

    def fake_chat(messages, **kwargs):
        calls.append(1)
        if len(calls) == 1:
            raise llm_service.LLMError("LLM_NETWORK_ERROR", "无法连接模型接口：connection reset")
        return {"content": "完成", "tool_calls": [],
                "message": {"role": "assistant", "content": "完成"},
                "model": "m", "usage": {}, "finish_reason": "stop"}

    events: list = []
    out = agent_service.run_agent(
        {"prompt": "hi", "model": "m", "base_url": "https://fake/v1",
         "api_key": "k", "timeout": 60.0},
        chat_fn=fake_chat,
        event_fn=events.append,
    )
    assert out["content"] == "完成"
    assert len(calls) == 2
    retries = [e for e in events if e.get("event") == "model_retry"]
    assert len(retries) == 1
    assert retries[0]["attempt"] == 1
    assert "无法连接模型接口" in str(retries[0].get("reason", ""))


def test_llm_transient_429_retries_then_fails(monkeypatch):
    """LLM_HTTP_ERROR(429) 重试耗尽（3 次）后以原错误码冒泡，不留僵尸。"""
    monkeypatch.setattr(agent_service, "_LLM_RETRY_WAITS", (0.01, 0.01, 0.01))
    calls: list = []

    def fake_chat(messages, **kwargs):
        calls.append(1)
        raise llm_service.LLMError("LLM_HTTP_ERROR", "接口返回 HTTP 429：限流",
                                   http_status=429)

    events: list = []
    with pytest.raises(agent_service.AgentError) as exc:
        agent_service.run_agent(
            {"prompt": "hi", "model": "m", "base_url": "https://fake/v1",
             "api_key": "k", "timeout": 60.0},
            chat_fn=fake_chat,
            event_fn=events.append,
        )
    assert exc.value.code == "LLM_HTTP_ERROR"
    assert len(calls) == 1 + agent_service._LLM_RETRY_MAX
    assert len([e for e in events if e.get("event") == "model_retry"]) == agent_service._LLM_RETRY_MAX
    assert [e for e in events if e.get("event") == "model_error"]


def test_llm_http_401_fails_immediately(monkeypatch):
    """LLM_HTTP_ERROR(401) 属鉴权错（非瞬态）：立即失败，不重试。"""
    monkeypatch.setattr(agent_service, "_LLM_RETRY_WAITS", (0.01, 0.01, 0.01))
    calls: list = []

    def fake_chat(messages, **kwargs):
        calls.append(1)
        raise llm_service.LLMError("LLM_HTTP_ERROR", "接口返回 HTTP 401：未授权",
                                   http_status=401)

    events: list = []
    with pytest.raises(agent_service.AgentError) as exc:
        agent_service.run_agent(
            {"prompt": "hi", "model": "m", "base_url": "https://fake/v1",
             "api_key": "k", "timeout": 60.0},
            chat_fn=fake_chat,
            event_fn=events.append,
        )
    assert exc.value.code == "LLM_HTTP_ERROR"
    assert len(calls) == 1
    assert not [e for e in events if e.get("event") == "model_retry"]


def test_llm_retry_respects_cancel(monkeypatch):
    """重试退避期间 cancel_event 置位：立即中止为 NODE_CANCELLED（不空等）。"""
    monkeypatch.setattr(agent_service, "_LLM_RETRY_WAITS", (0.2, 0.2, 0.2))
    event = threading.Event()

    def fake_chat(messages, **kwargs):
        # 首次调用后用户点「停止」：置位取消，随后进入退避看护时即应中止
        event.set()
        raise llm_service.LLMError("LLM_NETWORK_ERROR", "断连")

    events: list = []
    with pytest.raises(agent_service.AgentError) as exc:
        agent_service.run_agent(
            {"prompt": "hi", "model": "m", "base_url": "https://fake/v1",
             "api_key": "k", "timeout": 60.0},
            chat_fn=fake_chat,
            cancel_event=event,
            event_fn=events.append,
        )
    assert exc.value.code == "NODE_CANCELLED"
    # 走到过重试退避路径（先发了 model_retry，再看护到取消）
    assert [e for e in events if e.get("event") == "model_retry"]
    assert [e for e in events if e.get("event") == "cancelled"]


def test_llm_retry_skipped_when_stream_already_emitted(monkeypatch):
    """流式已流出正文增量后不再重试（避免内容重复），直接以原错误冒泡。"""
    monkeypatch.setattr(agent_service, "_LLM_RETRY_WAITS", (0.01, 0.01, 0.01))
    calls: list = []

    def fake_stream(messages, **kwargs):
        calls.append(1)
        on_delta = kwargs.get("on_delta")
        if on_delta is not None and len(calls) == 1:
            on_delta("已流出")
        raise llm_service.LLMError("LLM_NETWORK_ERROR", "流中断")

    monkeypatch.setattr(llm_service, "chat_completion_stream", fake_stream)
    with pytest.raises(agent_service.AgentError) as exc:
        agent_service.run_agent(
            {"prompt": "hi", "model": "m", "base_url": "https://fake/v1",
             "api_key": "k", "timeout": 60.0},
            stream=True,
        )
    assert exc.value.code == "LLM_NETWORK_ERROR"
    assert len(calls) == 1  # 已流出增量 → 不重试


# ---------------------------- 四阶段状态机（thinking/tool/observe/terminated） ----------------------------

def _final_response(content: str = "完成", model: str = "fake-model",
                    prompt: int = 1, completion: int = 1) -> dict:
    return {"content": content, "tool_calls": [],
            "message": {"role": "assistant", "content": content},
            "model": model, "usage": _usage(prompt, completion),
            "finish_reason": "stop"}


def _tool_call_response(calls: list, model: str = "fake-model") -> dict:
    return {"content": "", "tool_calls": calls,
            "message": {"role": "assistant", "content": "", "tool_calls": calls},
            "model": model, "usage": _usage(1, 1),
            "finish_reason": "tool_calls"}


def test_run_agent_state_trace_pure_text_and_observer():
    """纯文本轨迹为 thinking → terminated；observer 与 trace 一致；默认不含 trace 键。"""
    def fake_chat(messages, **kwargs):
        return _final_response("最终答案")

    data = {"prompt": "你好", "model": "m", "base_url": "https://fake/v1",
            "api_key": "sk"}
    observed: list = []
    out = agent_service.run_agent(
        data, chat_fn=fake_chat,
        state_observer=observed.append, include_trace=True)

    assert [r["state"] for r in out["trace"]] == ["thinking", "terminated"]
    assert [r["next"] for r in out["trace"]] == ["terminated", "__end__"]
    assert [r["seq"] for r in out["trace"]] == [1, 2]
    assert out["trace"] == observed
    assert out["content"] == "最终答案"
    assert out["truncated"] is False

    # 默认不传新参数：结果键集合与顺序保持兼容，不含 trace
    out_default = agent_service.run_agent(data, chat_fn=fake_chat)
    assert list(out_default.keys()) == [
        "content", "steps", "usage", "truncated", "model", "warnings"]
    assert "trace" not in out_default


def test_run_agent_state_observer_exception_is_swallowed():
    """state_observer 抛错不影响运行与结果。"""
    def fake_chat(messages, **kwargs):
        return _final_response("ok")

    def boom(record):
        raise RuntimeError("observer boom")

    out = agent_service.run_agent(
        {"prompt": "hi", "model": "m", "base_url": "https://fake/v1",
         "api_key": "sk"},
        chat_fn=fake_chat, state_observer=boom)
    assert out["content"] == "ok"
    assert "trace" not in out


def test_run_agent_state_trace_tool_round_and_events(monkeypatch):
    """多轮工具轨迹严格为 thinking→tool→observe→thinking→terminated，事件字段不变。"""
    monkeypatch.setattr(plugin_service, "get_plugin",
                        lambda plugin_id: _echo_manifest())
    rounds = {"n": 0}

    def fake_chat(messages, **kwargs):
        rounds["n"] += 1
        if rounds["n"] == 1:
            name = kwargs["tools"][0]["function"]["name"]
            return _tool_call_response([_tool_call("call_1", name, {"text": "hi"})])
        return _final_response("已回显")

    events: list = []
    out = agent_service.run_agent(
        {"prompt": "回显", "tools": ["plugin:demo:echo"],
         "model": "m", "base_url": "https://fake/v1", "api_key": "sk"},
        chat_fn=fake_chat,
        tool_runner=lambda name, args, timeout: {"echo": args.get("text")},
        event_fn=events.append,
        return_messages=True,
        include_trace=True,
    )

    assert [r["state"] for r in out["trace"]] == [
        "thinking", "tool", "observe", "thinking", "terminated"]
    assert [r["next"] for r in out["trace"]] == [
        "tool", "observe", "thinking", "terminated", "__end__"]
    assert [r["round"] for r in out["trace"]] == [1, 1, 1, 2, 2]
    assert [s["type"] for s in out["steps"]] == ["model", "tool", "model"]
    assert [m["role"] for m in out["messages"]] == [
        "system", "user", "assistant", "tool", "assistant"]

    names = [e["event"] for e in events]
    assert names == [
        "agent_start", "round_start", "model_end",
        "tool_start", "tool_end",
        "round_start", "model_end", "agent_end",
    ]
    start = next(e for e in events if e["event"] == "tool_start")
    end = next(e for e in events if e["event"] == "tool_end")
    assert start["round"] == 1 and start["kind"] == "plugin"
    assert start["tool_call_id"] == "call_1"
    assert start["args"] == {"text": "hi"}
    assert end["round"] == 1 and end["tool_call_id"] == "call_1"
    assert end["result_chars"] > 0
    assert "hi" in end["result_preview"]


def test_run_agent_no_tools_config_terminates_one_round():
    """未配置工具时即使模型返回 tool_calls 也只一轮终止，不执行工具。"""
    calls = {"n": 0}

    def fake_chat(messages, **kwargs):
        calls["n"] += 1
        return _tool_call_response([_tool_call("c1", "ghost_tool", {})])

    out = agent_service.run_agent(
        {"prompt": "hi", "tools": [], "model": "m",
         "base_url": "https://fake/v1", "api_key": "sk"},
        chat_fn=fake_chat, include_trace=True)

    assert calls["n"] == 1
    assert out["truncated"] is False
    assert [s["type"] for s in out["steps"]] == ["model"]
    assert [r["state"] for r in out["trace"]] == ["thinking", "terminated"]
    assert out["trace"][0]["reason"] == "no_tools"


def test_run_agent_max_steps_one_truncated(monkeypatch):
    """max_steps=1：完成一轮工具后截断，不再发起第二轮模型调用。"""
    monkeypatch.setattr(plugin_service, "get_plugin",
                        lambda plugin_id: _echo_manifest())
    model_calls = {"n": 0}
    tool_calls = {"n": 0}

    def fake_chat(messages, **kwargs):
        model_calls["n"] += 1
        name = kwargs["tools"][0]["function"]["name"]
        return _tool_call_response([_tool_call("call_x", name, {})])

    def runner(name, args, timeout):
        tool_calls["n"] += 1
        return {"echo": "x"}

    out = agent_service.run_agent(
        {"prompt": "一直调用工具", "tools": ["plugin:demo:echo"],
         "max_steps": 1, "model": "m",
         "base_url": "https://fake/v1", "api_key": "sk"},
        chat_fn=fake_chat, tool_runner=runner, include_trace=True)

    assert out["truncated"] is True
    assert model_calls["n"] == 1
    assert tool_calls["n"] == 1
    assert [s["type"] for s in out["steps"]] == ["model", "tool"]
    assert [r["state"] for r in out["trace"]] == [
        "thinking", "tool", "observe", "terminated"]
    assert out["trace"][-2]["next"] == "terminated"
    assert out["trace"][-2]["reason"] == "max_steps"


def test_run_agent_tool_arg_unknown_and_exception_continue(monkeypatch):
    """参数非法 / 未知工具 / 工具异常均转 observation，回到 thinking 继续。"""
    monkeypatch.setattr(plugin_service, "get_plugin",
                        lambda plugin_id: _echo_manifest())
    rounds = {"n": 0}

    def fake_chat(messages, **kwargs):
        rounds["n"] += 1
        if rounds["n"] == 1:
            name = kwargs["tools"][0]["function"]["name"]
            calls = [
                {"id": "c_badjson", "type": "function",
                 "function": {"name": name, "arguments": "{bad"}},
                _tool_call("c_unknown", "ghost_tool", {}),
                _tool_call("c_boom", name, {}),
            ]
            return _tool_call_response(calls)
        tool_msgs = [m for m in messages if m.get("role") == "tool"]
        assert [m["tool_call_id"] for m in tool_msgs] == [
            "c_badjson", "c_unknown", "c_boom"]
        return _final_response("恢复完成")

    def boom_runner(name, args, timeout):
        raise RuntimeError("boom")

    out = agent_service.run_agent(
        {"prompt": "测试容错", "tools": ["plugin:demo:echo"],
         "model": "m", "base_url": "https://fake/v1", "api_key": "sk"},
        chat_fn=fake_chat, tool_runner=boom_runner, include_trace=True)

    assert out["content"] == "恢复完成"
    tool_steps = [s for s in out["steps"] if s["type"] == "tool"]
    assert len(tool_steps) == 3
    assert "JSON" in tool_steps[0]["error"]
    assert "未知工具" in tool_steps[1]["error"]
    assert "boom" in tool_steps[2]["error"]
    assert [r["state"] for r in out["trace"]] == [
        "thinking", "tool", "observe", "thinking", "terminated"]


def test_run_agent_before_tool_denied_and_tool_result_passthrough(monkeypatch):
    """审批拒绝与 tool_result 直通：均不执行工具，observation 回填后继续。"""
    monkeypatch.setattr(plugin_service, "get_plugin",
                        lambda plugin_id: _echo_manifest())
    decisions = [
        {"approved": False, "reason": "用户拒绝执行该操作"},
        {"tool_result": {"custom": "value"}},
    ]
    decision_index = {"n": 0}
    rounds = {"n": 0}

    def before(entry, name, args):
        decision = decisions[decision_index["n"]]
        decision_index["n"] += 1
        return decision

    def fake_chat(messages, **kwargs):
        rounds["n"] += 1
        if rounds["n"] == 1:
            name = kwargs["tools"][0]["function"]["name"]
            return _tool_call_response([
                _tool_call("c_deny", name, {"text": "a"}),
                _tool_call("c_pass", name, {"text": "b"}),
            ])
        tool_msgs = [m for m in messages if m.get("role") == "tool"]
        assert "TOOL_APPROVAL_DENIED" in tool_msgs[0]["content"]
        assert json.loads(tool_msgs[1]["content"]) == {"custom": "value"}
        return _final_response("完成")

    executed: list = []
    out = agent_service.run_agent(
        {"prompt": "审批", "tools": ["plugin:demo:echo"],
         "model": "m", "base_url": "https://fake/v1", "api_key": "sk"},
        chat_fn=fake_chat,
        tool_runner=lambda name, args, timeout: executed.append((name, args)) or {"ok": True},
        before_tool=before,
    )

    assert executed == []
    tool_steps = [s for s in out["steps"] if s["type"] == "tool"]
    assert tool_steps[0]["denied"] is True
    assert json.loads(tool_steps[1]["result"]) == {"custom": "value"}
    assert out["content"] == "完成"


def test_run_agent_tool_cancelled_propagates(monkeypatch):
    """工具抛 NODE_CANCELLED：tool_end 后透传取消，终态事件只发一次。"""
    monkeypatch.setattr(plugin_service, "get_plugin",
                        lambda plugin_id: _echo_manifest())

    class _ToolCancelled(Exception):
        code = "NODE_CANCELLED"
        message = "工具已取消"

    def fake_chat(messages, **kwargs):
        name = kwargs["tools"][0]["function"]["name"]
        return _tool_call_response([_tool_call("c1", name, {})])

    def runner(name, args, timeout):
        raise _ToolCancelled()

    events: list = []
    with pytest.raises(agent_service.AgentError) as exc:
        agent_service.run_agent(
            {"prompt": "取消", "tools": ["plugin:demo:echo"],
             "model": "m", "base_url": "https://fake/v1", "api_key": "sk"},
            chat_fn=fake_chat, tool_runner=runner, event_fn=events.append)

    assert exc.value.code == "NODE_CANCELLED"
    tool_ends = [e for e in events if e["event"] == "tool_end"]
    assert len(tool_ends) == 1
    assert "工具已取消" in tool_ends[0]["error"]
    assert len([e for e in events if e["event"] == "agent_error"]) == 1
    assert events[-1]["event"] == "agent_error"
    assert events[-1]["code"] == "NODE_CANCELLED"


def test_run_agent_model_error_terminal_event_once():
    """模型错误：错误码透传，model_error 与终态 agent_error 各只发一次。"""
    def fake_chat(messages, **kwargs):
        raise llm_service.LLMError("LLM_HTTP_ERROR", "接口返回 HTTP 401：未授权",
                                   http_status=401)

    events: list = []
    with pytest.raises(agent_service.AgentError) as exc:
        agent_service.run_agent(
            {"prompt": "hi", "model": "m", "base_url": "https://fake/v1",
             "api_key": "k", "timeout": 60.0},
            chat_fn=fake_chat, event_fn=events.append)

    assert exc.value.code == "LLM_HTTP_ERROR"
    terminal = [e["event"] for e in events
                if e["event"] in ("model_error", "agent_error")]
    assert terminal == ["model_error", "agent_error"]
    assert events[-1]["code"] == "LLM_HTTP_ERROR"
    assert len([e for e in events if e["event"] == "agent_error"]) == 1


def test_run_agent_transient_retry_success_trace(monkeypatch):
    """瞬态错误重试一次后成功：仅一个 thinking 轨迹，model_retry 一次。"""
    monkeypatch.setattr(agent_service, "_LLM_RETRY_WAITS", (0.01, 0.01, 0.01))
    calls = {"n": 0}

    def fake_chat(messages, **kwargs):
        calls["n"] += 1
        if calls["n"] == 1:
            raise llm_service.LLMError("LLM_NETWORK_ERROR", "断连")
        return _final_response("完成")

    events: list = []
    out = agent_service.run_agent(
        {"prompt": "hi", "model": "m", "base_url": "https://fake/v1",
         "api_key": "k", "timeout": 60.0},
        chat_fn=fake_chat, event_fn=events.append, include_trace=True)

    assert out["content"] == "完成"
    assert calls["n"] == 2
    assert [r["state"] for r in out["trace"]] == ["thinking", "terminated"]
    assert len([e for e in events if e["event"] == "model_retry"]) == 1


def test_run_agent_resume_messages_and_message_hook_order():
    """resume_messages 尾部修复后接续，message_hook 触发顺序与 messages 一致。"""
    resume = [
        {"role": "user", "content": "问题"},
        {"role": "assistant", "content": "半截",
         "tool_calls": [{"id": "c1", "type": "function",
                         "function": {"name": "ghost_tool", "arguments": "{}"}}]},
    ]
    captured: dict = {}

    def fake_chat(messages, **kwargs):
        captured["messages"] = [dict(m) for m in messages]
        return _final_response("最终")

    hooked: list = []
    out = agent_service.run_agent(
        {"prompt": "续跑", "model": "m", "base_url": "https://fake/v1",
         "api_key": "sk"},
        chat_fn=fake_chat,
        resume_messages=resume,
        message_hook=hooked.append,
        return_messages=True,
    )

    assert [m["role"] for m in captured["messages"]] == [
        "user", "assistant", "tool"]
    assert "运行中断" in captured["messages"][2]["content"]
    assert [m["role"] for m in hooked] == [
        "user", "assistant", "tool", "assistant"]
    assert [m["role"] for m in out["messages"]] == [
        "user", "assistant", "tool", "assistant"]
    assert out["content"] == "最终"


def test_run_agent_subagent_fanout_order_and_usage(subagent_root):
    """同轮 ≥2 子 Agent 并发预执行：结果按 call 顺序消费、usage 合并。"""
    subagent_service.save_subagent({"id": "a", "name": "A"})
    subagent_service.save_subagent({"id": "b", "name": "B"})
    barrier = threading.Barrier(2)
    lock = threading.Lock()
    active = {"n": 0, "peak": 0}

    def runner(entry, args, timeout):
        task = args.get("task")
        with lock:
            active["n"] += 1
            active["peak"] = max(active["peak"], active["n"])
        barrier.wait(timeout=2)
        time.sleep(0.05 if task == "任务A" else 0.01)
        with lock:
            active["n"] -= 1
        return {"content": f"结果-{task}", "model": "child",
                "steps_count": 1, "truncated": False,
                "usage": _usage(1, 1) if task == "任务A" else _usage(2, 2),
                "warnings": []}

    rounds = {"n": 0}

    def fake_chat(messages, **kwargs):
        rounds["n"] += 1
        if rounds["n"] == 1:
            return _tool_call_response([
                _tool_call("c_a", "subagent_a", {"task": "任务A"}),
                _tool_call("c_b", "subagent_b", {"task": "任务B"}),
            ])
        return _final_response("汇总", prompt=1, completion=1)

    out = agent_service.run_agent(
        {"prompt": "并发", "tools": ["subagent:a", "subagent:b"],
         "max_steps": 3, "model": "m", "base_url": "https://fake/v1",
         "api_key": "sk"},
        chat_fn=fake_chat, subagent_runner=runner, include_trace=True)

    tool_steps = [s for s in out["steps"] if s["type"] == "tool"]
    assert [s["name"] for s in tool_steps] == ["subagent_a", "subagent_b"]
    assert "结果-任务A" in tool_steps[0]["result"]
    assert "结果-任务B" in tool_steps[1]["result"]
    assert active["peak"] == 2
    # fan-out 预计算分支保持既有行为：observation 原样序列化，父级 usage 仅累计父轮次（2+2）
    assert out["usage"]["total_tokens"] == 4
    assert [r["state"] for r in out["trace"]] == [
        "thinking", "tool", "observe", "thinking", "terminated"]


def test_run_agent_total_timeout_node_timeout_event_once(monkeypatch):
    """总超时：模型耗时超过 timeout 后在 tool 阶段剩余时间检查触发 NODE_TIMEOUT。"""
    monkeypatch.setattr(plugin_service, "get_plugin",
                        lambda plugin_id: _echo_manifest())

    def slow_chat(messages, **kwargs):
        # timeout 被钳制到最小 1.0s，睡 1.05s 保证剩余时间检查必然超时
        time.sleep(1.05)
        name = kwargs["tools"][0]["function"]["name"]
        return _tool_call_response([_tool_call("c1", name, {})])

    events: list = []
    started = time.monotonic()
    with pytest.raises(agent_service.AgentError) as exc:
        agent_service.run_agent(
            {"prompt": "超时", "tools": ["plugin:demo:echo"],
             "model": "m", "base_url": "https://fake/v1", "api_key": "sk"},
            chat_fn=slow_chat, timeout=1.0, event_fn=events.append,
            tool_runner=lambda name, args, timeout: {"ok": True})

    assert time.monotonic() - started < 1.5
    assert exc.value.code == "NODE_TIMEOUT"
    # 终态 agent_error 只发一次（terminal guard）
    terminal = [e for e in events if e["event"] == "agent_error"]
    assert len(terminal) == 1
    assert terminal[0]["code"] == "NODE_TIMEOUT"
    assert not [e for e in events if e["event"] == "agent_end"]


def test_run_agent_non_dict_response_failed_event_once():
    """模型返回非 dict：抛 NODE_AGENT_FAILED「模型返回格式异常」，终态事件只发一次。"""
    def bad_chat(messages, **kwargs):
        return "oops"

    events: list = []
    with pytest.raises(agent_service.AgentError) as exc:
        agent_service.run_agent(
            {"prompt": "hi", "model": "m", "base_url": "https://fake/v1",
             "api_key": "sk"},
            chat_fn=bad_chat, event_fn=events.append)

    assert exc.value.code == "NODE_AGENT_FAILED"
    assert exc.value.message == "模型返回格式异常"
    terminal = [e for e in events if e["event"] == "agent_error"]
    assert len(terminal) == 1
    assert terminal[0]["code"] == "NODE_AGENT_FAILED"
    assert not [e for e in events if e["event"] == "agent_end"]


def test_run_agent_before_tool_exception_propagates_original(monkeypatch):
    """before_tool 抛普通异常：原异常类型向调用方传播，终态 agent_error 只发一次。"""
    monkeypatch.setattr(plugin_service, "get_plugin",
                        lambda plugin_id: _echo_manifest())

    def fake_chat(messages, **kwargs):
        name = kwargs["tools"][0]["function"]["name"]
        return _tool_call_response([_tool_call("c1", name, {})])

    def before(entry, name, args):
        raise ValueError("boom")

    events: list = []
    with pytest.raises(ValueError, match="boom"):
        agent_service.run_agent(
            {"prompt": "审批异常", "tools": ["plugin:demo:echo"],
             "model": "m", "base_url": "https://fake/v1", "api_key": "sk"},
            chat_fn=fake_chat, before_tool=before, event_fn=events.append)

    terminal = [e for e in events if e["event"] == "agent_error"]
    assert len(terminal) == 1
    assert terminal[0]["code"] == "NODE_AGENT_FAILED"
    assert not [e for e in events if e["event"] == "agent_end"]


def test_run_agent_fanout_branch_failure_converted_to_observation(subagent_root):
    """fan-out 单分支失败（非 AgentError）：转错误 observation/step，另一分支成功并继续汇总。"""
    subagent_service.save_subagent({"id": "a", "name": "A"})
    subagent_service.save_subagent({"id": "b", "name": "B"})

    def runner(entry, args, timeout):
        task = args.get("task")
        if task == "任务B":
            raise RuntimeError("子任务失败")
        return {"content": f"结果-{task}", "model": "child",
                "steps_count": 1, "truncated": False,
                "usage": _usage(1, 1), "warnings": []}

    rounds = {"n": 0}
    seen_tool_ids: list = []

    def fake_chat(messages, **kwargs):
        rounds["n"] += 1
        if rounds["n"] == 1:
            return _tool_call_response([
                _tool_call("c_a", "subagent_a", {"task": "任务A"}),
                _tool_call("c_b", "subagent_b", {"task": "任务B"}),
            ])
        tool_msgs = [m for m in messages if m.get("role") == "tool"]
        seen_tool_ids.extend(m["tool_call_id"] for m in tool_msgs)
        return _final_response("汇总")

    out = agent_service.run_agent(
        {"prompt": "并发容错", "tools": ["subagent:a", "subagent:b"],
         "max_steps": 3, "model": "m", "base_url": "https://fake/v1",
         "api_key": "sk"},
        chat_fn=fake_chat, subagent_runner=runner, include_trace=True)

    assert rounds["n"] == 2
    assert seen_tool_ids == ["c_a", "c_b"]
    tool_steps = [s for s in out["steps"] if s["type"] == "tool"]
    assert [s["name"] for s in tool_steps] == ["subagent_a", "subagent_b"]
    assert "结果-任务A" in tool_steps[0]["result"]
    assert "error" not in tool_steps[0]
    assert tool_steps[1]["error"] == "子任务失败"
    assert out["content"] == "汇总"
    assert [r["state"] for r in out["trace"]] == [
        "thinking", "tool", "observe", "thinking", "terminated"]


def test_run_agent_fanout_branch_cancelled_propagates(subagent_root):
    """fan-out 分支抛 NODE_CANCELLED：向上透传取消，不再继续后续轮次。"""
    subagent_service.save_subagent({"id": "a", "name": "A"})
    subagent_service.save_subagent({"id": "b", "name": "B"})

    def runner(entry, args, timeout):
        task = args.get("task")
        if task == "任务B":
            raise agent_service.AgentError("NODE_CANCELLED", "子任务已取消")
        return {"content": f"结果-{task}", "model": "child",
                "steps_count": 1, "truncated": False,
                "usage": _usage(1, 1), "warnings": []}

    rounds = {"n": 0}

    def fake_chat(messages, **kwargs):
        rounds["n"] += 1
        return _tool_call_response([
            _tool_call("c_a", "subagent_a", {"task": "任务A"}),
            _tool_call("c_b", "subagent_b", {"task": "任务B"}),
        ])

    events: list = []
    with pytest.raises(agent_service.AgentError) as exc:
        agent_service.run_agent(
            {"prompt": "并发取消", "tools": ["subagent:a", "subagent:b"],
             "max_steps": 3, "model": "m", "base_url": "https://fake/v1",
             "api_key": "sk"},
            chat_fn=fake_chat, subagent_runner=runner, event_fn=events.append)

    assert exc.value.code == "NODE_CANCELLED"
    assert rounds["n"] == 1
    terminal = [e for e in events if e["event"] == "agent_error"]
    assert len(terminal) == 1
    assert terminal[0]["code"] == "NODE_CANCELLED"
    assert not [e for e in events if e["event"] == "agent_end"]


def test_run_agent_max_steps_three_truncated(monkeypatch):
    """max_steps=3：模型每轮都请求工具，3 轮后截断，无多余调用。"""
    monkeypatch.setattr(plugin_service, "get_plugin",
                        lambda plugin_id: _echo_manifest())
    model_calls = {"n": 0}
    tool_calls = {"n": 0}

    def fake_chat(messages, **kwargs):
        model_calls["n"] += 1
        name = kwargs["tools"][0]["function"]["name"]
        return _tool_call_response([
            _tool_call(f"call_{model_calls['n']}", name, {})])

    def runner(name, args, timeout):
        tool_calls["n"] += 1
        return {"echo": "x"}

    out = agent_service.run_agent(
        {"prompt": "一直调用工具", "tools": ["plugin:demo:echo"],
         "max_steps": 3, "model": "m",
         "base_url": "https://fake/v1", "api_key": "sk"},
        chat_fn=fake_chat, tool_runner=runner, include_trace=True)

    assert out["truncated"] is True
    assert model_calls["n"] == 3
    assert tool_calls["n"] == 3
    assert [s["type"] for s in out["steps"]] == [
        "model", "tool", "model", "tool", "model", "tool"]
    assert [r["state"] for r in out["trace"]] == [
        "thinking", "tool", "observe",
        "thinking", "tool", "observe",
        "thinking", "tool", "observe",
        "terminated"]
    assert [r["next"] for r in out["trace"]] == [
        "tool", "observe", "thinking",
        "tool", "observe", "thinking",
        "tool", "observe", "terminated",
        "__end__"]
    assert out["trace"][-2]["reason"] == "max_steps"
    assert out["trace"][-1]["state"] == "terminated"
