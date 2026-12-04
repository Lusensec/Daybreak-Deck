"""tests/test_llm_service.py：AI 模型配置（config/llm.json 原子读写与校验）。"""
from __future__ import annotations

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


def test_chat_empty_prompt_and_no_attachment_rejected(monkeypatch):
    _capture_chat(monkeypatch)
    with pytest.raises(llm_service.LLMError) as e:
        llm_service.chat("", model="m", base_url="https://fake.example/v1", api_key="sk-test")
    assert e.value.code == "LLM_EMPTY_PROMPT"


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
