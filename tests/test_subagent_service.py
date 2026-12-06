"""子 Agent 配置 service：config/subagents.json 的 CRUD 与校验。

覆盖：
  - 新增 / 更新 / 查询 / 删除
  - 非法 ID、非法 tools_mode
  - 默认值（max_steps / timeout / tools_mode）
  - 损坏配置不阻塞列表
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from bridge import subagent_service  # noqa: E402

_REPO_ROOT = Path(__file__).resolve().parent.parent


@pytest.fixture
def iso_root(tmp_path):
    """隔离项目根：配置写入临时目录。"""
    subagent_service.set_root(tmp_path)
    yield tmp_path
    subagent_service.set_root(_REPO_ROOT)


def test_save_list_get_delete(iso_root):
    saved = subagent_service.save_subagent({
        "id": "researcher",
        "name": "资料研究员",
        "description": "负责收集资料",
        "system_prompt": "你是研究员",
        "model": "gpt-test",
        "tools_mode": "custom",
        "tools": ["builtin:read_file"],
        "max_steps": 5,
        "timeout": 30,
    })
    assert saved["id"] == "researcher"
    assert saved["max_steps"] == 5
    assert saved["timeout"] == 30.0
    assert saved["tools"] == ["builtin:read_file"]

    items = subagent_service.list_subagents()
    assert [item["id"] for item in items] == ["researcher"]
    assert subagent_service.get_subagent("researcher")["name"] == "资料研究员"

    subagent_service.delete_subagent("researcher")
    assert subagent_service.list_subagents() == []
    with pytest.raises(subagent_service.SubagentError) as exc:
        subagent_service.get_subagent("researcher")
    assert exc.value.code == "SUBAGENT_NOT_FOUND"


def test_save_same_id_overwrites(iso_root):
    subagent_service.save_subagent({"id": "a", "name": "旧名"})
    subagent_service.save_subagent({"id": "a", "name": "新名"})
    items = subagent_service.list_subagents()
    assert len(items) == 1
    assert items[0]["name"] == "新名"


def test_defaults(iso_root):
    item = subagent_service.save_subagent({"id": "worker"})
    assert item["name"] == "worker"
    assert item["max_steps"] == subagent_service._DEFAULT_MAX_STEPS
    assert item["timeout"] == subagent_service._DEFAULT_TIMEOUT
    assert item["tools_mode"] == "inherit"
    assert item["tools"] == []
    assert item["max_input_tokens"] is None
    assert item["reasoning_effort"] == ""


def test_token_limits_and_reasoning(iso_root):
    item = subagent_service.save_subagent({
        "id": "limits", "max_input_tokens": 32000, "max_tokens": 4096,
        "reasoning_effort": "high",
    })
    assert item["max_input_tokens"] == 32000
    assert item["max_tokens"] == 4096
    assert item["reasoning_effort"] == "high"

    item = subagent_service.save_subagent({"id": "limits", "max_input_tokens": -5})
    assert item["max_input_tokens"] == 0


def test_bad_id_and_mode(iso_root):
    with pytest.raises(subagent_service.SubagentError) as exc:
        subagent_service.save_subagent({"id": "含 空格"})
    assert exc.value.code == "SUBAGENT_BAD_ID"

    with pytest.raises(subagent_service.SubagentError) as exc:
        subagent_service.save_subagent({"id": "ok", "tools_mode": "all"})
    assert exc.value.code == "SUBAGENT_INVALID"


def test_no_upper_limit_for_steps_and_timeout(iso_root):
    item = subagent_service.save_subagent({
        "id": "x", "max_steps": 9999, "timeout": 99999, "temperature": 9,
    })
    assert item["max_steps"] == 9999
    assert item["timeout"] == 99999
    assert item["temperature"] == 2.0

    item = subagent_service.save_subagent({
        "id": "x", "max_steps": 0, "timeout": 0,
    })
    assert item["max_steps"] == 1
    assert item["timeout"] == 1


def test_corrupt_config_is_ignored(iso_root):
    path = subagent_service.config_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("{not json", encoding="utf-8")
    assert subagent_service.list_subagents() == []

    path.write_text(json.dumps({"subagents": [{"id": "ok"},
                                              {"id": "非法 ID"}]}),
                    encoding="utf-8")
    ids = [item["id"] for item in subagent_service.list_subagents()]
    assert ids == ["ok"]
