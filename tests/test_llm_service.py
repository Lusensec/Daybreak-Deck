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
