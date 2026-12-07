"""tests/test_llm_service.py：AI 模型配置（config/llm.json 原子读写与校验）。"""
from __future__ import annotations

import base64
import json
import sys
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
    assert cfg["provider"] == "deepseek"
    assert cfg["base_url"] == "https://api.deepseek.com/v1"
    assert cfg["model"] == "deepseek-chat"
    assert cfg["enabled"] is False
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
    assert raw["model"] == "deepseek-reasoner"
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
    assert llm_service.get_config()["provider"] == "deepseek"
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
