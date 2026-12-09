"""提示词优化服务测试。"""
import pytest

from bridge import llm_service, prompt_service


def _fake_config(**overrides):
    cfg = {
        "model": "deepseek-chat",
        "base_url": "https://api.deepseek.com/v1",
        "api_key": "sk-test",
    }
    cfg.update(overrides)
    return cfg


def _patch_chat(monkeypatch, content: str, finish_reason: str = "stop"):
    captured: dict = {}

    def fake_chat(messages, **kwargs):
        captured["messages"] = messages
        captured.update(kwargs)
        return {
            "content": content,
            "model": kwargs.get("model") or "fake",
            "usage": {"total_tokens": 10},
            "finish_reason": finish_reason,
        }

    monkeypatch.setattr(llm_service, "get_config", lambda: _fake_config())
    monkeypatch.setattr(llm_service, "chat_completion", fake_chat)
    return captured


def test_optimize_uses_global_model_and_strips_fence(monkeypatch):
    captured = _patch_chat(
        monkeypatch, "```text\n你是数据分析助手，输出 Markdown 表格。\n```")

    result = prompt_service.optimize(
        "agent_task", "帮我分析数据", {"name": "数据分析", "tools": ["read_file"]})

    assert result["optimized"] == "你是数据分析助手，输出 Markdown 表格。"
    assert result["model"] == "deepseek-chat"
    assert captured["model"] == "deepseek-chat"
    assert captured["base_url"] == "https://api.deepseek.com/v1"
    assert captured["api_key"] == "sk-test"
    assert captured["temperature"] == 0.2
    assert "tools" not in captured
    assert captured["messages"][0]["role"] == "system"
    assert "read_file" in captured["messages"][1]["content"]


def test_optimize_reports_variable_changes(monkeypatch):
    _patch_chat(
        monkeypatch,
        "分析 ${node.output} 和 ${local.x}，保持简洁。")

    result = prompt_service.optimize(
        "agent_task", "分析 ${node.output} 和 ${global.tone}，保持简洁。")

    assert result["missing_variables"] == ["${global.tone}"]
    assert result["added_variables"] == ["${local.x}"]
    assert any("丢失" in w for w in result["warnings"])
    assert any("新增" in w for w in result["warnings"])


def test_optimize_ignores_literal_ellipsis_placeholder(monkeypatch):
    _patch_chat(
        monkeypatch,
        "你是新闻分析助手。\n- 原样保留所有 ${...} 变量占位符，不得改名、删除或新增。")

    result = prompt_service.optimize("agent_system", "你是热点新闻记者")

    assert result["added_variables"] == []
    assert not any("新增" in w for w in result["warnings"])
    assert "${...}" in result["optimized"]


def test_optimize_still_detects_real_added_variable(monkeypatch):
    _patch_chat(monkeypatch, "请输出 ${foo.bar}")

    result = prompt_service.optimize("agent_task", "请输出结果")

    assert result["added_variables"] == ["${foo.bar}"]
    assert any("新增" in w for w in result["warnings"])


def test_system_prompt_forbids_meta_rules(monkeypatch):
    captured = _patch_chat(monkeypatch, "你是系统提示词")

    prompt_service.optimize("agent_system", "你是助手")

    system = captured["messages"][0]["content"]
    assert "元说明" in system
    assert "示例占位符" in system
    assert "只输出系统提示词正文" in system


def test_optimize_requires_global_model(monkeypatch):
    monkeypatch.setattr(
        llm_service, "get_config", lambda: _fake_config(api_key=""))

    with pytest.raises(prompt_service.PromptError) as err:
        prompt_service.optimize("agent_task", "写一段提示词")

    assert err.value.code == "PROMPT_NO_MODEL"


def test_optimize_rejects_unknown_kind():
    with pytest.raises(prompt_service.PromptError) as err:
        prompt_service.optimize("unknown", "写一段提示词")
    assert err.value.code == "PROMPT_KIND_INVALID"


def test_optimize_rejects_too_long_text(monkeypatch):
    _patch_chat(monkeypatch, "ok")
    with pytest.raises(prompt_service.PromptError) as err:
        prompt_service.optimize("agent_task", "x" * (prompt_service._MAX_INPUT + 1))
    assert err.value.code == "PROMPT_TOO_LONG"


def test_optimize_empty_text_supports_generation(monkeypatch):
    captured = _patch_chat(monkeypatch, "根据上下文生成的提示词")

    result = prompt_service.optimize(
        "subagent_description", "",
        {"name": "代码助手", "paired_system_prompt": "你是代码助手"})

    assert result["optimized"] == "根据上下文生成的提示词"
    assert "（空）" in captured["messages"][1]["content"]
    assert captured["max_tokens"] == 600


def test_optimize_warns_on_truncated_output(monkeypatch):
    _patch_chat(monkeypatch, "被截断的提示词", finish_reason="length")
    result = prompt_service.optimize("agent_task", "写一段提示词")
    assert result["truncated"] is True
    assert any("截断" in w for w in result["warnings"])


def test_subagent_description_prompt_has_routing_rules(monkeypatch):
    captured = _patch_chat(monkeypatch, "处理代码审查，适合在需要检查改动时使用。")

    result = prompt_service.optimize(
        "subagent_description", "", {"name": "代码助手"})

    system = captured["messages"][0]["content"]
    assert "调用说明" in system
    assert "200 字" in system
    assert result["optimized"].startswith("处理代码审查")


def test_agent_description_kind_short_max_tokens(monkeypatch):
    captured = _patch_chat(monkeypatch, "负责读取与整理工作区文件，适合批量处理文本任务。")

    result = prompt_service.optimize(
        "agent_description", "整理文件",
        {"name": "文件助手", "tools": ["read_file"]})

    assert result["optimized"].startswith("负责读取")
    assert captured["max_tokens"] == 600


def test_agent_description_prompt_targets_responsibility(monkeypatch):
    captured = _patch_chat(monkeypatch, "负责数据分析与报表生成。")

    prompt_service.optimize("agent_description", "分析数据")

    system = captured["messages"][0]["content"]
    assert "职责说明" in system
    assert "200 字" in system


def test_agent_description_too_long_warns(monkeypatch):
    _patch_chat(monkeypatch, "x" * 520)

    result = prompt_service.optimize("agent_description", "整理文件")

    assert any("职责说明建议控制在 200 字以内" in w for w in result["warnings"])
