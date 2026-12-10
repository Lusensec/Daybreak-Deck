"""tests/test_history_service.py：对话历史压缩回归。

覆盖：needs_compress 阈值/条数判断、compress 的保留窗口、旧消息输入上限
（丢弃最早条目）、摘要截断、已有摘要合并进提示词、缺模型配置时不压缩。
"""
from __future__ import annotations

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from bridge import history_service, llm_service  # noqa: E402


def _msgs(n: int, chars: int = 700) -> list:
    return [
        {"role": "user" if i % 2 == 0 else "assistant",
         "content": f"第{i}条" + "x" * chars, "ts": f"t{i}"}
        for i in range(n)
    ]


CFG = {"model": "m", "base_url": "https://api.example.com/v1",
       "api_key": "sk-test", "protocol": "chat_completions"}


def test_needs_compress_short_history():
    assert not history_service.needs_compress(_msgs(9))
    # 条数足够但总字符数未超阈值（30 × 300 = 9000 < 12000）
    assert not history_service.needs_compress(_msgs(30, 300))


def test_needs_compress_long_history():
    assert history_service.needs_compress(_msgs(20, 700))
    assert history_service.needs_compress(_msgs(20, 10000))


def test_compress_without_model_config_returns_none():
    assert history_service.compress(_msgs(20), "", {}) is None
    # 有配置但保留窗口外没有消息（仅 9 条以内）时也不压缩
    assert history_service.compress(_msgs(8), "", CFG) is None


def test_compress_keeps_recent_and_returns_summary(monkeypatch):
    calls: list = []

    def fake_chat(prompt, **kwargs):
        calls.append({"prompt": prompt, **kwargs})
        return {"content": "压缩摘要", "model": "m", "usage": {}}

    monkeypatch.setattr(llm_service, "chat", fake_chat)
    msgs = _msgs(20)
    comp = history_service.compress(msgs, "", CFG)
    assert comp is not None
    assert len(comp["keep"]) == 8
    assert comp["keep"] == msgs[-8:]
    assert comp["summary"] == "压缩摘要"
    # 压缩输入包含最早一条的内容
    assert "第2条" in calls[0]["prompt"]
    assert calls[0]["system_prompt"] and "压缩" in calls[0]["system_prompt"]


def test_compress_prior_summary_merged(monkeypatch):
    calls: list = []

    def fake_chat(prompt, **kwargs):
        calls.append(prompt)
        return {"content": "新摘要", "model": "m", "usage": {}}

    monkeypatch.setattr(llm_service, "chat", fake_chat)
    comp = history_service.compress(_msgs(20), "旧摘要", CFG)
    assert comp is not None
    assert comp["summary"] == "新摘要"
    assert "[已有摘要]" in calls[0] and "旧摘要" in calls[0]
    assert "[待压缩对话]" in calls[0]


def test_compress_input_cap_drops_oldest(monkeypatch):
    calls: list = []

    def fake_chat(prompt, **kwargs):
        calls.append(prompt)
        return {"content": "摘要", "model": "m", "usage": {}}

    monkeypatch.setattr(llm_service, "chat", fake_chat)
    # 92 条旧消息 × 1000 字符 ≈ 92000 > 输入上限 20000：
    # 最早的条目被丢弃，较近的仍保留在输入里
    comp = history_service.compress(_msgs(100, 1000), "", CFG)
    assert comp is not None
    assert "第4条" not in calls[0]
    assert "第84条" in calls[0]


def test_compress_summary_truncated(monkeypatch):
    monkeypatch.setattr(llm_service, "chat", lambda prompt, **kw: {
        "content": "y" * 5000, "model": "m", "usage": {}})
    comp = history_service.compress(_msgs(20), "", CFG)
    assert comp is not None
    assert len(comp["summary"]) == 4000


def test_compress_llm_error_propagates(monkeypatch):
    def boom(prompt, **kwargs):
        raise llm_service.LLMError("LLM_UNREACHABLE", "模型不可达")

    monkeypatch.setattr(llm_service, "chat", boom)
    with pytest.raises(llm_service.LLMError):
        history_service.compress(_msgs(20), "", CFG)
