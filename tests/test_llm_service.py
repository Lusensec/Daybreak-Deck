"""tests/test_llm_service.py：AI 模型配置（config/llm.json 原子读写与校验）。"""
from __future__ import annotations

import base64
import json
import sys
import threading
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import pytest  # noqa: E402

from bridge import llm_service  # noqa: E402


@pytest.fixture
def iso_root(tmp_path):
    llm_service.set_root(tmp_path)
    yield tmp_path
    llm_service.set_root(Path(__file__).resolve().parent.parent)


def test_missing_file_defaults(iso_root):
    cfg = llm_service.get_config()
    # 无内置默认供应商/模型：空配置回落为自定义空模板
    assert cfg["provider"] == "custom"
    assert cfg["base_url"] == ""
    assert cfg["model"] == ""
    assert cfg["enabled"] is True
    assert cfg["temperature"] == 0.7


def test_generate_image_saves_all_results(iso_root, monkeypatch):
    payload = base64.b64encode(b"fake-png-bytes").decode()
    monkeypatch.setattr(
        llm_service, "_request_json",
        lambda *a, **k: {"data": [
            {"b64_json": payload, "revised_prompt": "r1"},
            {"b64_json": payload, "revised_prompt": "r2"},
        ]},
    )
    out = llm_service.generate_image(
        "cat", model="fake-image", n=2,
        base_url="https://fake.example/v1", api_key="k")
    assert len(out["images"]) == 2
    for item in out["images"]:
        assert item["path"]
        assert Path(item["path"]).read_bytes() == b"fake-png-bytes"
        assert Path(item["path"]).parent == iso_root / "data" / "workflow-assets"


def test_save_roundtrip(iso_root):
    out = llm_service.save_config({
        "api_key": "sk-test",
        "model": "deepseek-reasoner",
        "temperature": 1.25,
        "enabled": True,
    })
    assert out["api_key"] == "sk-test"
    assert out["temperature"] == 1.25
    raw = json.loads((iso_root / "config" / "llm.json").read_text(encoding="utf-8"))
    active = next(m for m in raw["models"] if m["id"] == raw["active_id"])
    assert active["model"] == "deepseek-reasoner"
    assert llm_service.get_config()["enabled"] is True


def test_save_rejects_invalid(iso_root):
    with pytest.raises(llm_service.LLMError) as e1:
        llm_service.save_config({"no_such": 1})
    assert e1.value.code == "LLM_KEY_INVALID"
    with pytest.raises(llm_service.LLMError):
        llm_service.save_config({"temperature": 3})
    with pytest.raises(llm_service.LLMError):
        llm_service.save_config({"base_url": "ftp://example.com"})
    with pytest.raises(llm_service.LLMError):
        llm_service.save_config({})
    assert not (iso_root / "config" / "llm.json").exists()


def test_corrupt_file_falls_back(iso_root):
    path = iso_root / "config" / "llm.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("{not json", encoding="utf-8")
    assert llm_service.get_config()["provider"] == "custom"
    assert llm_service.save_config({"model": "gpt-4o"})["model"] == "gpt-4o"


def test_test_connection_requires_key(iso_root):
    with pytest.raises(llm_service.LLMError) as e:
        llm_service.test_connection()
    assert e.value.code == "LLM_NO_API_KEY"


def _capture_chat(monkeypatch) -> dict:
    captured: dict = {}

    def fake_request_json(method, url, api_key, timeout, body=None):
        captured["url"] = url
        captured["body"] = body or {}
        return {"choices": [{"message": {"content": "ok"}}], "model": "fake", "usage": {}}

    monkeypatch.setattr(llm_service, "_request_json", fake_request_json)
    return captured


def test_chat_with_image_and_text_file(tmp_path, monkeypatch):
    """图片转 data URL，文本文件内联为文本块，多个附件按顺序拼入同一条消息。"""
    captured = _capture_chat(monkeypatch)
    image = tmp_path / "a.png"
    image.write_bytes(b"\x89PNG\r\n\x1a\n" + b"0" * 16)
    note = tmp_path / "note.txt"
    note.write_text("附件内容", encoding="utf-8")

    out = llm_service.chat(
        "看图并总结",
        model="vision", base_url="https://fake.example/v1", api_key="sk-test",
        attachments=[
            {"name": "图片", "type": "file:image", "value": str(image)},
            {"name": "note.txt", "type": "file:txt", "value": str(note)},
        ],
    )

    assert out["content"] == "ok"
    content = captured["body"]["messages"][-1]["content"]
    assert isinstance(content, list)
    assert content[0] == {"type": "text", "text": "看图并总结"}
    assert content[1]["type"] == "image_url"
    assert content[1]["image_url"]["url"].startswith("data:image/png;base64,")
    assert content[2]["type"] == "text"
    assert "附件内容" in content[2]["text"]


def test_chat_attachment_only_allowed(tmp_path, monkeypatch):
    """只有附件、没有提示词时仍然可以发起请求。"""
    captured = _capture_chat(monkeypatch)
    pdf = tmp_path / "a.pdf"
    pdf.write_bytes(b"%PDF-1.4")

    llm_service.chat(
        "",
        model="vision", base_url="https://fake.example/v1", api_key="sk-test",
        attachments=[{"name": "a.pdf", "type": "file:pdf", "value": str(pdf)}],
    )

    content = captured["body"]["messages"][-1]["content"]
    assert content[0]["type"] == "file"
    assert content[0]["file"]["filename"] == "a.pdf"
    assert content[0]["file"]["file_data"].startswith("data:application/pdf;base64,")


def test_chat_passes_optional_model_params(monkeypatch):
    """最大输入与思考等级填写后才写入请求体，最大输出沿用 max_tokens。"""
    captured = _capture_chat(monkeypatch)
    llm_service.chat(
        "你好", model="m", base_url="https://fake.example/v1", api_key="sk-test",
        max_input_tokens=32768, max_tokens=1024, reasoning_effort="HIGH",
    )
    body = captured["body"]
    assert body["max_input_tokens"] == 32768
    assert body["max_tokens"] == 1024
    assert body["reasoning_effort"] == "high"


def test_message_char_limit():
    """Agent 单条消息字符上限推导：未配置回退 8000，已配置取 max(8000, tokens*0.5)。"""
    assert llm_service.message_char_limit(0) == 8000
    assert llm_service.message_char_limit(None) == 8000
    assert llm_service.message_char_limit("bad") == 8000
    # 推导值低于兜底时仍不低于 8000
    assert llm_service.message_char_limit(1000) == 8000
    assert llm_service.message_char_limit(16384) == 8192
    # 456704 tokens → 228352 字符
    assert llm_service.message_char_limit(456704) == 228352


def test_chat_omits_unset_optional_model_params(monkeypatch):
    """0 / 空值时不发送可选参数，兼容不支持这些字段的接口。"""
    captured = _capture_chat(monkeypatch)
    llm_service.chat(
        "你好", model="m", base_url="https://fake.example/v1", api_key="sk-test",
        max_input_tokens=0, reasoning_effort="",
    )
    assert "max_input_tokens" not in captured["body"]
    assert "reasoning_effort" not in captured["body"]


def test_chat_accepts_extended_reasoning_levels(monkeypatch):
    captured = _capture_chat(monkeypatch)
    for level in ("none", "minimal", "low", "medium", "high", "xhigh", "max"):
        llm_service.chat(
            "你好", model="m", base_url="https://fake.example/v1",
            api_key="sk-test", reasoning_effort=level,
        )
        assert captured["body"]["reasoning_effort"] == level


def test_chat_rejects_invalid_optional_model_params(monkeypatch):
    _capture_chat(monkeypatch)
    with pytest.raises(llm_service.LLMError) as e1:
        llm_service.chat(
            "你好", model="m", base_url="https://fake.example/v1", api_key="sk-test",
            max_input_tokens=-1,
        )
    assert e1.value.code == "LLM_INVALID"
    with pytest.raises(llm_service.LLMError) as e2:
        llm_service.chat(
            "你好", model="m", base_url="https://fake.example/v1", api_key="sk-test",
            reasoning_effort="最高",
        )
    assert e2.value.code == "LLM_INVALID"


def test_chat_empty_prompt_and_no_attachment_rejected(monkeypatch):
    _capture_chat(monkeypatch)
    with pytest.raises(llm_service.LLMError) as e:
        llm_service.chat("", model="m", base_url="https://fake.example/v1", api_key="sk-test")
    assert e.value.code == "LLM_EMPTY_PROMPT"


def test_chat_completion_tools_and_tool_calls(monkeypatch):
    """chat_completion 写入 tools/tool_choice，并原样保留 assistant tool_calls。"""
    captured: dict = {}
    calls = [{"id": "c1", "type": "function",
              "function": {"name": "f", "arguments": "{}"}}]

    def fake_request_json(method, url, api_key, timeout, body=None):
        captured["url"] = url
        captured["body"] = body or {}
        return {
            "choices": [{"message": {"role": "assistant", "content": "",
                                     "tool_calls": calls},
                         "finish_reason": "tool_calls"}],
            "model": "m1",
            "usage": {"total_tokens": 9},
        }

    monkeypatch.setattr(llm_service, "_request_json", fake_request_json)
    out = llm_service.chat_completion(
        [{"role": "user", "content": "hi"}],
        model="m", base_url="https://fake.example/v1", api_key="sk-test",
        tools=[{"type": "function", "function": {"name": "f"}}],
    )

    body = captured["body"]
    assert body["stream"] is False
    assert body["tools"][0]["function"]["name"] == "f"
    assert body["tool_choice"] == "auto"
    assert out["tool_calls"] == calls
    assert out["message"]["role"] == "assistant"
    assert out["finish_reason"] == "tool_calls"
    assert out["model"] == "m1"
    assert out["usage"]["total_tokens"] == 9


def test_chat_completion_without_tools_omits_fields(monkeypatch):
    captured: dict = {}

    def fake_request_json(method, url, api_key, timeout, body=None):
        captured["body"] = body or {}
        return {"choices": [{"message": {"content": "ok"},
                             "finish_reason": "stop"}],
                "model": "m", "usage": {}}

    monkeypatch.setattr(llm_service, "_request_json", fake_request_json)
    out = llm_service.chat_completion(
        [{"role": "user", "content": "hi"}],
        model="m", base_url="https://fake.example/v1", api_key="sk-test",
    )
    assert "tools" not in captured["body"]
    assert "tool_choice" not in captured["body"]
    assert out["content"] == "ok"
    assert out["tool_calls"] == []


def test_chat_completion_rejects_empty_messages(monkeypatch):
    _capture_chat(monkeypatch)
    with pytest.raises(llm_service.LLMError) as e:
        llm_service.chat_completion(
            [], model="m", base_url="https://fake.example/v1", api_key="sk-test")
    assert e.value.code == "LLM_EMPTY_MESSAGES"


class _FakeStreamResponse:
    """模拟 urlopen 上下文管理器：按行产出 SSE bytes。"""

    def __init__(self, lines):
        self._lines = lines

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def __iter__(self):
        return iter(self._lines)


def _sse(chunks):
    lines = []
    for chunk in chunks:
        lines.append(("data: " + json.dumps(chunk, ensure_ascii=False) + "\n\n").encode("utf-8"))
    lines.append(b"data: [DONE]\n\n")
    return lines


def _patch_urlopen_stream(monkeypatch, chunks):
    captured: dict = {}

    def fake_urlopen(req, timeout=60):
        captured["request"] = req
        captured["timeout"] = timeout
        return _FakeStreamResponse(_sse(chunks))

    monkeypatch.setattr(llm_service.urllib.request, "urlopen", fake_urlopen)
    return captured


def test_chat_completion_stream_accumulates_content(monkeypatch):
    _patch_urlopen_stream(monkeypatch, [
        {"model": "m", "choices": [{"delta": {"role": "assistant", "content": "你"}}]},
        {"choices": [{"delta": {"content": "好"}, "finish_reason": None}]},
        {"choices": [{"delta": {}, "finish_reason": "stop"}],
         "usage": {"total_tokens": 9}},
    ])
    deltas: list[str] = []
    out = llm_service.chat_completion_stream(
        [{"role": "user", "content": "hi"}],
        on_delta=deltas.append,
        model="m", base_url="https://fake.example/v1", api_key="sk-test",
    )
    assert deltas == ["你", "好"]
    assert out["content"] == "你好"
    assert out["message"]["content"] == "你好"
    assert out["model"] == "m"
    assert out["usage"]["total_tokens"] == 9
    assert out["finish_reason"] == "stop"
    assert out["tool_calls"] == []


def test_chat_completion_stream_merges_tool_call_fragments(monkeypatch):
    _patch_urlopen_stream(monkeypatch, [
        {"choices": [{"delta": {"tool_calls": [
            {"index": 0, "id": "call_1", "type": "function",
             "function": {"name": "read_file", "arguments": ""}},
        ]}}]},
        {"choices": [{"delta": {"tool_calls": [
            {"index": 0, "function": {"arguments": '{"path":'}},
        ]}}]},
        {"choices": [{"delta": {"tool_calls": [
            {"index": 0, "function": {"arguments": '"a.txt"}'}},
        ]}}]},
        {"choices": [{"delta": {}, "finish_reason": "tool_calls"}]},
    ])
    out = llm_service.chat_completion_stream(
        [{"role": "user", "content": "读文件"}],
        tools=[{"type": "function", "function": {"name": "read_file"}}],
        model="m", base_url="https://fake.example/v1", api_key="sk-test",
    )
    assert len(out["tool_calls"]) == 1
    call = out["tool_calls"][0]
    assert call["id"] == "call_1"
    assert call["function"]["name"] == "read_file"
    assert json.loads(call["function"]["arguments"]) == {"path": "a.txt"}
    assert out["message"]["tool_calls"] == out["tool_calls"]


def test_chat_completion_stream_sends_stream_true(monkeypatch):
    captured = _patch_urlopen_stream(monkeypatch, [
        {"choices": [{"delta": {"content": "ok"}}]},
    ])
    llm_service.chat_completion_stream(
        [{"role": "user", "content": "hi"}],
        model="m", base_url="https://fake.example/v1", api_key="sk-test",
    )
    body = json.loads(captured["request"].data.decode("utf-8"))
    assert body["stream"] is True
    assert captured["request"].get_header("Accept") == "text/event-stream"


def test_chat_completion_stream_separates_reasoning_and_content(monkeypatch):
    _patch_urlopen_stream(monkeypatch, [
        {"choices": [{"delta": {"reasoning_content": "思考过程", "content": ""}}]},
        {"choices": [{"delta": {"reasoning_content": "（续）", "content": ""}}]},
        {"choices": [{"delta": {"content": "答案"}}]},
    ])
    deltas: list[str] = []
    reasoning: list[str] = []
    out = llm_service.chat_completion_stream(
        [{"role": "user", "content": "hi"}],
        on_delta=deltas.append,
        on_reasoning=reasoning.append,
        model="m", base_url="https://fake.example/v1", api_key="sk-test",
    )
    # 思考增量独立回调，不混入正文与最终 content
    assert deltas == ["答案"]
    assert reasoning == ["思考过程", "（续）"]
    assert out["content"] == "答案"
    assert out["message"]["reasoning_content"] == "思考过程（续）"
    # 未传 on_reasoning 时行为不变（思考内容仍不出现在正文里）
    llm_service.chat_completion_stream(
        [{"role": "user", "content": "hi"}],
        model="m", base_url="https://fake.example/v1", api_key="sk-test",
    )


def test_build_user_content_without_attachments():
    """无附件时返回纯字符串（空文本也返回字符串）。"""
    assert llm_service.build_user_content("你好") == "你好"
    assert llm_service.build_user_content("  你好  ") == "你好"
    assert llm_service.build_user_content("") == ""
    assert llm_service.build_user_content("", None) == ""
    assert llm_service.build_user_content("", []) == ""


def test_build_user_content_with_text_file(tmp_path):
    """文本附件展开为文本片段，包含文件内容与文件名。"""
    note = tmp_path / "a.txt"
    note.write_text("文件正文", encoding="utf-8")

    content = llm_service.build_user_content(
        "总结一下",
        [{"name": "a.txt", "type": "text", "value": str(note)}],
    )

    assert isinstance(content, list)
    assert content[0] == {"type": "text", "text": "总结一下"}
    texts = [p for p in content if p.get("type") == "text"]
    assert len(texts) == 2
    assert "文件正文" in texts[1]["text"]
    assert "a.txt" in texts[1]["text"]


def test_build_user_content_with_image(tmp_path):
    """图片附件转为 data URL 形式的 image_url 片段。"""
    png = base64.b64decode(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8"
        "z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
    )
    image = tmp_path / "a.png"
    image.write_bytes(png)

    content = llm_service.build_user_content(
        "",
        [{"name": "a.png", "type": "image", "value": str(image)}],
    )

    assert isinstance(content, list)
    assert content[0]["type"] == "image_url"
    assert content[0]["image_url"]["url"].startswith("data:image/png;base64,")


def test_build_user_content_empty_attachment_falls_back_to_text():
    """value 为空或非 dict 的附件按无附件处理。"""
    assert llm_service.build_user_content(
        "只有文本", [{"name": "a.txt", "type": "text", "value": "  "}]) == "只有文本"
    assert llm_service.build_user_content("只有文本", ["bad", None]) == "只有文本"


def test_chat_video_attachment_unsupported(tmp_path, monkeypatch):
    _capture_chat(monkeypatch)
    video = tmp_path / "v.mp4"
    video.write_bytes(b"0")
    with pytest.raises(llm_service.LLMError) as e:
        llm_service.chat(
            "",
            model="m", base_url="https://fake.example/v1", api_key="sk-test",
            attachments=[{"name": "v.mp4", "type": "file:video", "value": str(video)}],
        )
    assert e.value.code == "LLM_ATTACHMENT_UNSUPPORTED"


# ---- 模型目录：新字段迁移、校验与上游 /models ----

def test_legacy_model_entries_get_new_defaults(iso_root):
    path = iso_root / "config" / "llm.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({
        "enabled": True,
        "active_id": "custom",
        "models": [{
            "id": "custom", "name": "旧模型", "provider": "custom",
            "base_url": "https://fake.example/v1", "api_key": "sk-old",
            "model": "old-model", "temperature": 0.7, "max_tokens": 2048,
        }],
    }), encoding="utf-8")

    cfg = llm_service.get_config()
    assert cfg["model"] == "old-model"
    assert cfg["display_name"] == ""
    assert cfg["model_display"] == "old-model"
    assert cfg["max_input_tokens"] == 0
    assert cfg["reasoning_effort"] == ""
    assert cfg["protocol"] == "chat_completions"


def test_update_model_persists_all_new_fields(iso_root):
    added = llm_service.add_model({"name": "工作模型", "model": "real-id"})
    mid = next(m["id"] for m in added["models"] if m["name"] == "工作模型")
    result = llm_service.update_model(mid, {
        "display_name": "  对外助手  ",
        "max_input_tokens": 131072,
        "max_tokens": 8192,
        "reasoning_effort": "high",
        "protocol": "responses",
    })
    entry = next(m for m in result["models"] if m["id"] == mid)
    assert entry["display_name"] == "对外助手"
    assert entry["max_input_tokens"] == 131072
    assert entry["max_tokens"] == 8192
    assert entry["reasoning_effort"] == "high"
    assert entry["protocol"] == "responses"

    cfg = llm_service.get_config()
    assert cfg["model"] == "real-id"  # 无内置默认条目，激活回落到首个模型
    llm_service.set_active(mid)
    assert llm_service.get_config()["model_display"] == "对外助手"

    with pytest.raises(llm_service.LLMError):
        llm_service.update_model(mid, {"protocol": "anthropic"})
    with pytest.raises(llm_service.LLMError):
        llm_service.update_model(mid, {"max_input_tokens": -1})


def test_list_remote_models_parses_and_sorts(iso_root, monkeypatch):
    captured: dict = {}

    def fake_request_json(method, url, api_key, timeout, body=None):
        captured.update(method=method, url=url, api_key=api_key, timeout=timeout)
        return {"data": [
            {"id": "z-model"}, {"model": "a-model"}, "a-model", {"id": ""},
        ]}

    monkeypatch.setattr(llm_service, "_request_json", fake_request_json)
    out = llm_service.list_remote_models({
        "base_url": "https://fake.example/v1/", "api_key": "sk-remote"})
    assert out == {"models": ["a-model", "z-model"], "count": 2}
    assert captured["method"] == "GET"
    assert captured["url"] == "https://fake.example/v1/models"
    assert captured["api_key"] == "sk-remote"
    assert captured["timeout"] == 20.0
    assert llm_service._api_root("https://fake.example/v1/responses") == \
        "https://fake.example/v1"


def test_list_remote_models_explicit_empty_key_does_not_use_saved(iso_root, monkeypatch):
    llm_service.save_config({"api_key": "sk-saved"})
    with pytest.raises(llm_service.LLMError) as e:
        llm_service.list_remote_models({"base_url": "https://fake.example/v1", "api_key": ""})
    assert e.value.code == "LLM_NO_API_KEY"


def test_list_remote_models_rejects_bad_payload(iso_root, monkeypatch):
    monkeypatch.setattr(llm_service, "_request_json",
                        lambda *a, **k: {"object": "list"})
    with pytest.raises(llm_service.LLMError) as e:
        llm_service.list_remote_models({
            "base_url": "https://fake.example/v1", "api_key": "sk"})
    assert e.value.code == "LLM_BAD_RESPONSE"


# ---- OpenAI Responses 协议适配 ----

def test_responses_non_stream_converts_messages_tools_and_output(monkeypatch):
    captured: dict = {}
    parsed = {
        "id": "resp_1", "model": "gpt-test", "status": "completed",
        "output": [
            {"type": "message", "content": [{"type": "output_text", "text": "已完成"}]},
            {"type": "function_call", "call_id": "call_1", "name": "read_file",
             "arguments": '{"path":"a.txt"}'},
        ],
        "usage": {"input_tokens": 11, "output_tokens": 7, "total_tokens": 18},
    }

    def fake_request_json(method, url, api_key, timeout, body=None):
        captured.update(url=url, body=body or {})
        return parsed

    monkeypatch.setattr(llm_service, "_request_json", fake_request_json)
    messages = [
        {"role": "system", "content": "系统指令"},
        {"role": "user", "content": "读文件"},
        {"role": "assistant", "content": "", "tool_calls": [
            {"id": "call_0", "type": "function",
             "function": {"name": "read_file", "arguments": '{"path":"b.txt"}'}},
        ]},
        {"role": "tool", "tool_call_id": "call_0", "content": "文件内容"},
    ]
    out = llm_service.chat_completion(
        messages, protocol="responses", model="gpt", base_url="https://fake.example/v1",
        api_key="sk", max_tokens=2048, reasoning_effort="high",
        tools=[{"type": "function", "function": {
            "name": "read_file", "description": "读取", "parameters": {"type": "object"}}}],
    )

    assert captured["url"] == "https://fake.example/v1/responses"
    body = captured["body"]
    assert body["instructions"] == "系统指令"
    assert body["max_output_tokens"] == 2048
    assert body["reasoning"] == {"effort": "high"}
    assert body["stream"] is False
    assert body["tools"][0] == {
        "type": "function", "name": "read_file", "description": "读取",
        "parameters": {"type": "object"},
    }
    assert body["tool_choice"] == "auto"
    input_items = body["input"]
    assert input_items[0] == {"role": "user", "content": "读文件"}
    assert input_items[1]["type"] == "function_call"
    assert input_items[2]["type"] == "function_call_output"
    assert out["content"] == "已完成"
    assert out["tool_calls"][0]["function"]["name"] == "read_file"
    assert out["message"]["tool_calls"] == out["tool_calls"]
    assert out["usage"]["prompt_tokens"] == 11
    assert out["usage"]["completion_tokens"] == 7


def test_responses_stream_merges_text_and_function_call(monkeypatch):
    _patch_urlopen_stream(monkeypatch, [
        {"type": "response.output_text.delta", "delta": "你好"},
        {"type": "response.output_item.added", "item": {
            "type": "function_call", "id": "item_1", "call_id": "call_1",
            "name": "read_file", "arguments": ""}},
        {"type": "response.function_call_arguments.delta",
         "item_id": "item_1", "delta": '{"path":'},
        {"type": "response.function_call_arguments.delta",
         "item_id": "item_1", "delta": '"a.txt"}'},
        {"type": "response.output_item.done", "item": {
            "type": "function_call", "id": "item_1", "call_id": "call_1",
            "name": "read_file", "arguments": '{"path":"a.txt"}'}},
        {"type": "response.completed", "response": {
            "model": "gpt-test", "status": "completed",
            "usage": {"input_tokens": 5, "output_tokens": 3}}},
    ])
    deltas: list[str] = []
    out = llm_service.chat_completion_stream(
        [{"role": "user", "content": "读文件"}], on_delta=deltas.append,
        protocol="responses", model="gpt", base_url="https://fake.example/v1",
        api_key="sk", tools=[{"type": "function", "function": {"name": "read_file"}}],
    )
    assert deltas == ["你好"]
    assert out["content"] == "你好"
    assert len(out["tool_calls"]) == 1
    call = out["tool_calls"][0]
    assert call["id"] == "call_1"
    assert call["function"]["name"] == "read_file"
    assert json.loads(call["function"]["arguments"]) == {"path": "a.txt"}
    assert out["usage"]["total_tokens"] == 8
    assert out["finish_reason"] == "completed"


def test_responses_protocol_dispatches_all_chat_entrypoints(monkeypatch):
    calls: list[dict] = []

    def fake_responses(root, key, model_name, messages, **kwargs):
        calls.append(kwargs)
        return {"content": "ok", "tool_calls": [],
                "message": {"role": "assistant", "content": "ok"},
                "model": model_name, "usage": {}, "finish_reason": "completed"}

    monkeypatch.setattr(llm_service, "_responses_call", fake_responses)
    remote = dict(model="gpt", base_url="https://fake.example/v1", api_key="sk")
    llm_service.chat("hi", protocol="responses", **remote)
    llm_service.chat_completion([{"role": "user", "content": "hi"}],
                                protocol="responses", **remote)
    llm_service.chat_completion_stream([{"role": "user", "content": "hi"}],
                                       protocol="responses", **remote)
    assert len(calls) == 3
    assert calls[0]["stream"] is False
    assert calls[1]["stream"] is False
    assert calls[2]["stream"] is True
    assert llm_service._protocol("openai_responses") == "responses"
    assert llm_service._protocol("openai_chat") == "chat_completions"


class _ScriptedStreamResponse:
    """按脚本产出流式行：bytes 直接产出；('sleep', 秒) 表示静默等待一段。"""

    def __init__(self, script):
        self._script = script
        self.closed = False

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def close(self):
        self.closed = True

    def __iter__(self):
        for item in self._script:
            if self.closed:
                return
            if isinstance(item, tuple) and item and item[0] == "sleep":
                time.sleep(float(item[1]))
                continue
            yield item


def test_stream_idle_timeout_resolution(monkeypatch):
    """空闲超时默认 300s、不超过总超时；可用环境变量覆盖，非法值回落默认。"""
    monkeypatch.delenv("DAYBREAK_LLM_STREAM_IDLE_TIMEOUT", raising=False)
    assert llm_service._stream_idle_timeout(600) == 300.0
    assert llm_service._stream_idle_timeout(30) == 30.0
    assert llm_service._stream_idle_timeout(0) == 1.0
    monkeypatch.setenv("DAYBREAK_LLM_STREAM_IDLE_TIMEOUT", "45")
    assert llm_service._stream_idle_timeout(600) == 45.0
    monkeypatch.setenv("DAYBREAK_LLM_STREAM_IDLE_TIMEOUT", "bad")
    assert llm_service._stream_idle_timeout(600) == 300.0


def test_chat_completion_stream_idle_timeout_ignores_heartbeat(monkeypatch):
    """SSE 心跳不算有效进度：只发心跳不发内容时，空闲超时仍判定挂起并中止。"""
    monkeypatch.delenv("DAYBREAK_LLM_STREAM_IDLE_TIMEOUT", raising=False)
    monkeypatch.setattr(llm_service, "_STREAM_IDLE_TIMEOUT_DEFAULT", 1.0)

    def fake_urlopen(req, timeout=60):
        def _heartbeat():
            while True:
                time.sleep(0.05)
                yield b": keepalive\n\n"
        return _ScriptedStreamResponse(_heartbeat())

    monkeypatch.setattr(llm_service.urllib.request, "urlopen", fake_urlopen)
    with pytest.raises(llm_service.LLMError) as e:
        llm_service.chat_completion_stream(
            [{"role": "user", "content": "hi"}],
            model="m", base_url="https://fake.example/v1", api_key="sk-test",
        )
    assert e.value.code == "LLM_STREAM_IDLE_TIMEOUT"


def test_chat_completion_stream_idle_timer_resets_on_content(monkeypatch):
    """正文/思考增量会重置空闲计时：单次间隔短于空闲上限时，慢速长流可正常完成。"""
    monkeypatch.delenv("DAYBREAK_LLM_STREAM_IDLE_TIMEOUT", raising=False)
    monkeypatch.setattr(llm_service, "_STREAM_IDLE_TIMEOUT_DEFAULT", 1.0)

    def fake_urlopen(req, timeout=60):
        lines = []
        for text in ("a", "b", "c"):
            chunk = {"choices": [{"delta": {"content": text}}]}
            lines.append(("data: " + json.dumps(chunk, ensure_ascii=False) + "\n\n").encode("utf-8"))
            lines.append(("sleep", 0.45))
        lines.append(b"data: [DONE]\n\n")
        return _ScriptedStreamResponse(lines)

    monkeypatch.setattr(llm_service.urllib.request, "urlopen", fake_urlopen)
    out = llm_service.chat_completion_stream(
        [{"role": "user", "content": "hi"}],
        model="m", base_url="https://fake.example/v1", api_key="sk-test",
    )
    assert out["content"] == "abc"


def test_chat_completion_stream_cancel_event_interrupts_idle_stream(monkeypatch):
    """流静默（无新行到达）期间置位取消事件：读取应立刻中止，不等空闲超时。"""
    monkeypatch.delenv("DAYBREAK_LLM_STREAM_IDLE_TIMEOUT", raising=False)
    monkeypatch.setattr(llm_service, "_STREAM_IDLE_TIMEOUT_DEFAULT", 300.0)

    def fake_urlopen(req, timeout=60):
        def _slow():
            while True:
                yield ("sleep", 0.1)
        return _ScriptedStreamResponse(_slow())

    monkeypatch.setattr(llm_service.urllib.request, "urlopen", fake_urlopen)
    cancel = threading.Event()
    timer = threading.Timer(0.1, cancel.set)
    timer.start()
    started = time.monotonic()
    try:
        with pytest.raises(llm_service.LLMError) as e:
            llm_service.chat_completion_stream(
                [{"role": "user", "content": "hi"}],
                model="m", base_url="https://fake.example/v1", api_key="sk-test",
                timeout=300.0, cancel_event=cancel,
            )
    finally:
        timer.cancel()
    assert e.value.code == "LLM_CANCELLED"
    assert time.monotonic() - started < 5.0


def test_responses_stream_idle_timeout_ignores_heartbeat(monkeypatch):
    """Responses 流式路径同样受空闲超时约束：只有心跳没有有效增量会中止。"""
    monkeypatch.delenv("DAYBREAK_LLM_STREAM_IDLE_TIMEOUT", raising=False)
    monkeypatch.setattr(llm_service, "_STREAM_IDLE_TIMEOUT_DEFAULT", 1.0)

    def fake_urlopen(req, timeout=60):
        def _heartbeat():
            while True:
                time.sleep(0.05)
                yield b": keepalive\n\n"
        return _ScriptedStreamResponse(_heartbeat())

    monkeypatch.setattr(llm_service.urllib.request, "urlopen", fake_urlopen)
    with pytest.raises(llm_service.LLMError) as e:
        llm_service.chat_completion_stream(
            [{"role": "user", "content": "hi"}], protocol="responses",
            model="gpt", base_url="https://fake.example/v1", api_key="sk",
        )
    assert e.value.code == "LLM_STREAM_IDLE_TIMEOUT"
