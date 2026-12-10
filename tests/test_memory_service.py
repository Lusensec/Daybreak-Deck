"""Agent 记忆测试：两级存取、上限校验、Agent 删除联动与注入拼接。"""
import pytest

from bridge import memory_service as ms


@pytest.fixture(autouse=True)
def _root(tmp_path, monkeypatch):
    monkeypatch.setattr(ms, "_PROJECT_ROOT", tmp_path)
    return tmp_path


def test_get_texts_empty():
    texts = ms.get_texts("aid1")
    assert texts["global"] == ""
    assert texts["agent"] == ""


def test_save_and_get_global():
    ms.save_text("global", "", "所有 Agent 共享约定")
    texts = ms.get_texts("aid1")
    assert texts["global"] == "所有 Agent 共享约定"
    assert texts["agent"] == ""


def test_save_and_get_agent_scoped():
    ms.save_text("agent", "aid1", "该 Agent 专属记忆")
    assert ms.get_texts("aid1")["agent"] == "该 Agent 专属记忆"
    # 其他 Agent 看不到
    assert ms.get_texts("aid2")["agent"] == ""


def test_save_overwrites():
    ms.save_text("global", "", "旧")
    ms.save_text("global", "", "新")
    assert ms.get_texts("")["global"] == "新"


def test_invalid_scope():
    with pytest.raises(ms.MemoryError) as exc:
        ms.save_text("bogus", "", "x")
    assert exc.value.code == "MEMORY_SCOPE_INVALID"


def test_agent_scope_requires_id():
    with pytest.raises(ms.MemoryError) as exc:
        ms.save_text("agent", "", "x")
    assert exc.value.code == "MEMORY_AGENT_REQUIRED"


def test_too_long():
    with pytest.raises(ms.MemoryError) as exc:
        ms.save_text("global", "", "x" * (ms._SAVE_LIMIT + 1))
    assert exc.value.code == "MEMORY_TOO_LONG"


def test_delete_agent_only_removes_agent_scope():
    ms.save_text("global", "", "全局")
    ms.save_text("agent", "aid1", "专属")
    ms.delete_agent("aid1")
    assert ms.get_texts("aid1")["agent"] == ""
    assert ms.get_texts("")["global"] == "全局"


def test_compose_block_empty():
    assert ms.compose_block("aid1") == ""


def test_compose_block_joins_both():
    ms.save_text("global", "", "全局内容G")
    ms.save_text("agent", "aid1", "专属内容A")
    block = ms.compose_block("aid1")
    assert "全局记忆" in block and "本 Agent 记忆" in block
    assert "全局内容G" in block and "专属内容A" in block
    # 其他 Agent 只有全局段，不含 aid1 的专属内容
    assert "专属内容A" not in ms.compose_block("aid2")


def test_compose_block_truncates():
    ms.save_text("global", "", "G" * (ms._INJECT_LIMIT + 100))
    block = ms.compose_block("")
    assert "（全局记忆过长，已截断）" in block
    assert len(block) < ms._INJECT_LIMIT + 400


# ---------------------------------------------------------------- 自动沉淀
CFG = {"model": "m", "base_url": "https://api.example.com/v1",
       "api_key": "k", "protocol": "chat_completions"}


def test_auto_extract_saves_merged_memory(monkeypatch):
    prompts: list = []

    def fake_chat(prompt, **kwargs):
        prompts.append(prompt)
        return {"content": "用户偏好：回复要简短", "model": "m", "usage": {}}

    monkeypatch.setattr(ms.llm_service, "chat", fake_chat)
    out = ms.auto_extract("aid1", "请帮我记住：喜欢简洁", "已记录", CFG)
    assert out["saved"] is True
    assert ms.get_texts("aid1")["agent"] == "用户偏好：回复要简短"
    # 模型输入包含本轮对话
    assert "请帮我记住：喜欢简洁" in prompts[0]


def test_auto_extract_existing_memory_passed_to_model(monkeypatch):
    ms.save_text("agent", "aid1", "项目使用 Vue")
    prompts: list = []

    def fake_chat(prompt, **kwargs):
        prompts.append(prompt)
        return {"content": "项目使用 Vue\n用户偏好：简洁", "model": "m", "usage": {}}

    monkeypatch.setattr(ms.llm_service, "chat", fake_chat)
    out = ms.auto_extract("aid1", "记住偏好", "好的", CFG)
    assert out["saved"] is True
    assert "项目使用 Vue" in prompts[0]  # 已有记忆并入输入，由模型决定去重


def test_auto_extract_none_writes_nothing(monkeypatch):
    monkeypatch.setattr(
        ms.llm_service, "chat", lambda p, **kw: {"content": "NONE", "model": "m"})
    out = ms.auto_extract("aid1", "闲聊几句", "哈哈哈", CFG)
    assert out["saved"] is False and out["reason"] == "nothing_to_save"
    assert ms.get_texts("aid1")["agent"] == ""


def test_auto_extract_without_model_cfg(monkeypatch):
    out = ms.auto_extract("aid1", "x", "y", {})
    assert out["saved"] is False and out["reason"] == "model_unavailable"


def test_auto_extract_llm_error_swallowed(monkeypatch):
    def boom(prompt, **kwargs):
        raise RuntimeError("网络错误")

    monkeypatch.setattr(ms.llm_service, "chat", boom)
    out = ms.auto_extract("aid1", "x", "y", CFG)
    assert out["saved"] is False
    assert out["reason"].startswith("llm_error")


def test_auto_extract_invalid_agent_id():
    with pytest.raises(ms.MemoryError) as exc:
        ms.auto_extract("bad id!", "x", "y", CFG)
    assert exc.value.code == "MEMORY_AGENT_INVALID"

