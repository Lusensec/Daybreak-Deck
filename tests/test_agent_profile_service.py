"""tests/test_agent_profile_service.py：全局 Agent 定义库回归。

覆盖：
  - 新建/读取/列表默认值与工具
  - 保存 revision 递增、expected_revision 冲突
  - 非法 ID / 不存在 / 保存不存在的定义
  - 复制（新 ID、名称后缀、revision 从 1 开始）
  - 删除（定义文件与 sessions 目录）
  - 引用统计（扫描 data/workflows 的 agent 节点）
  - resolve：定义字段 + 全局模型配置，且不带 prompt
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from bridge import agent_profile_service  # noqa: E402
from bridge import llm_service  # noqa: E402
from bridge import workflow_service  # noqa: E402


@pytest.fixture
def iso_root(tmp_path):
    workflow_service.set_root(tmp_path)
    yield tmp_path


def _write_workflow(root: Path, wid: str, name: str, nodes: list) -> None:
    folder = root / "data" / "workflows"
    folder.mkdir(parents=True, exist_ok=True)
    (folder / f"{wid}.json").write_text(
        json.dumps({"id": wid, "name": name, "nodes": nodes, "edges": []},
                   ensure_ascii=False),
        encoding="utf-8",
    )


def test_create_and_get_defaults(iso_root):
    doc = agent_profile_service.create_agent("客服助手")
    assert doc["id"]
    assert doc["name"] == "客服助手"
    assert doc["revision"] == 1
    assert "builtin:read_file" in doc["tools"]
    assert doc["temperature"] == 0.7
    assert doc["max_steps"] == 50
    assert doc["timeout"] == 600.0
    # 定义不保存模型密钥
    assert "model" not in doc and "api_key" not in doc

    loaded = agent_profile_service.get_agent(doc["id"])
    assert loaded["name"] == "客服助手"
    assert loaded["revision"] == 1


def test_create_default_name(iso_root):
    doc = agent_profile_service.create_agent("")
    assert doc["name"] == "未命名 Agent"


def test_list_agents(iso_root):
    a = agent_profile_service.create_agent("A")
    b = agent_profile_service.create_agent("B")
    items = agent_profile_service.list_agents()
    ids = {item["id"] for item in items}
    assert ids == {a["id"], b["id"]}
    assert all("usage_count" in item for item in items)


def test_save_increments_revision_and_cas(iso_root):
    doc = agent_profile_service.create_agent("A")
    saved = agent_profile_service.save_agent(
        {**doc, "description": "说明"}, expected_revision=1)
    assert saved["revision"] == 2
    assert saved["description"] == "说明"

    # 旧版本再次保存：必须冲突
    with pytest.raises(agent_profile_service.AgentProfileError) as ei:
        agent_profile_service.save_agent(doc, expected_revision=1)
    assert ei.value.code == "AGENT_CONFLICT"


def test_save_missing_agent(iso_root):
    with pytest.raises(agent_profile_service.AgentProfileError) as ei:
        agent_profile_service.save_agent({"id": "missing", "name": "X"})
    assert ei.value.code == "AGENT_NOT_FOUND"


def test_bad_id(iso_root):
    with pytest.raises(agent_profile_service.AgentProfileError) as ei:
        agent_profile_service.get_agent("../evil")
    assert ei.value.code == "AGENT_BAD_ID"


def test_save_ignores_prompt_and_secrets(iso_root):
    doc = agent_profile_service.create_agent("A")
    saved = agent_profile_service.save_agent({
        **doc,
        "prompt": "节点任务不应写入定义",
        "api_key": "sk-secret",
        "model": "m",
        "base_url": "https://x",
    })
    assert "prompt" not in saved
    assert "api_key" not in saved
    assert "model" not in saved
    assert "base_url" not in saved


def test_duplicate_agent(iso_root):
    doc = agent_profile_service.create_agent("原始")
    copy = agent_profile_service.duplicate_agent(doc["id"])
    assert copy["id"] != doc["id"]
    assert copy["name"] == "原始 副本"
    assert copy["revision"] == 1
    assert copy["tools"] == doc["tools"]


def test_workflow_binding_field_roundtrip(iso_root):
    """workflow_id 全链路带出：缺省 ""；create/save/get/resolve/duplicate/列表摘要。"""
    doc = agent_profile_service.create_agent("A")
    assert doc["workflow_id"] == ""
    wf = workflow_service.create_workflow("目标工作流")
    saved = agent_profile_service.save_agent({**doc, "workflow_id": wf["id"]})
    assert saved["workflow_id"] == wf["id"]
    assert agent_profile_service.get_agent(doc["id"])["workflow_id"] == wf["id"]
    assert agent_profile_service.resolve(doc["id"])["workflow_id"] == wf["id"]
    copy = agent_profile_service.duplicate_agent(doc["id"])
    assert copy["workflow_id"] == wf["id"]
    # 列表摘要带出 workflow_id（工作流视图反查绑定 Agent 用）
    item = next(i for i in agent_profile_service.list_agents() if i["id"] == doc["id"])
    assert item["workflow_id"] == wf["id"]


def test_save_agent_rejects_missing_workflow(iso_root):
    doc = agent_profile_service.create_agent("A")
    with pytest.raises(agent_profile_service.AgentProfileError) as ei:
        agent_profile_service.save_agent({**doc, "workflow_id": "no-such"})
    assert ei.value.code == "AGENT_WORKFLOW_NOT_FOUND"
    # 空绑定不校验，保存正常
    saved = agent_profile_service.save_agent({**doc, "workflow_id": ""})
    assert saved["workflow_id"] == ""


def test_delete_agent_removes_sessions(iso_root):
    doc = agent_profile_service.create_agent("A")
    session_dir = agent_profile_service.sessions_dir(doc["id"])
    session_dir.mkdir(parents=True, exist_ok=True)
    (session_dir / "main.json").write_text("{}", encoding="utf-8")
    shots_dir = agent_profile_service.agents_dir() / "screenshots" / doc["id"]
    (shots_dir / "req-1").mkdir(parents=True)
    (shots_dir / "req-1" / "agent-1.png").write_bytes(b"\x89PNG")

    agent_profile_service.delete_agent(doc["id"])
    with pytest.raises(agent_profile_service.AgentProfileError):
        agent_profile_service.get_agent(doc["id"])
    assert not session_dir.exists()
    assert not shots_dir.exists()


def test_usage_scans_workflow_nodes(iso_root):
    doc = agent_profile_service.create_agent("A")
    other = agent_profile_service.create_agent("B")
    _write_workflow(iso_root, "wf1", "流程一", [
        {"id": "n1", "type": "agent", "data": {"agent_id": doc["id"]}},
        {"id": "n2", "type": "agent", "data": {"agent_id": doc["id"]}},
        {"id": "n3", "type": "agent", "data": {"agent_id": other["id"]}},
        {"id": "n4", "type": "agent", "data": {}},
    ])

    result = agent_profile_service.usage(doc["id"])
    assert result["workflow_count"] == 1
    assert result["node_count"] == 2
    assert result["references"][0]["workflow_name"] == "流程一"

    listed = {item["id"]: item for item in agent_profile_service.list_agents()}
    assert listed[doc["id"]]["usage_count"] == 2
    assert listed[other["id"]]["usage_count"] == 1


def test_resolve_uses_global_llm_config(iso_root, monkeypatch):
    doc = agent_profile_service.create_agent("A")
    monkeypatch.setattr(llm_service, "get_config", lambda: {
        "model": "deepseek-chat",
        "display_name": "工作助手",
        "model_display": "工作助手",
        "base_url": "https://api.example.com/v1",
        "api_key": "sk-test",
        "protocol": "responses",
        "max_input_tokens": 65536,
        "max_tokens": 8192,
    })

    data = agent_profile_service.resolve(doc["id"])
    assert data["model"] == "deepseek-chat"
    assert data["model_display"] == "工作助手"
    assert data["base_url"] == "https://api.example.com/v1"
    assert data["api_key"] == "sk-test"
    assert data["protocol"] == "responses"
    assert data["max_input_tokens"] == 65536
    assert data["max_tokens"] == 8192  # 仍是默认 65536，跟随全局输出上限
    assert data["agent_id"] == doc["id"]
    assert data["agent_revision"] == 1
    assert "prompt" not in data

    # Agent 显式设置过的输入/输出上限优先于全局默认
    agent_profile_service.save_agent(
        {**doc, "max_tokens": 12345, "max_input_tokens": 54321}, expected_revision=1)
    resolved = agent_profile_service.resolve(doc["id"])
    assert resolved["max_tokens"] == 12345
    assert resolved["max_input_tokens"] == 54321


def test_mode_default_and_validation(iso_root):
    # 新建默认 manual
    doc = agent_profile_service.create_agent("A")
    assert doc["mode"] == "manual"

    # 保存 auto 保留
    saved = agent_profile_service.save_agent(
        {**doc, "mode": "auto"}, expected_revision=1)
    assert saved["mode"] == "auto"
    assert agent_profile_service.resolve(doc["id"])["mode"] == "auto"

    # 非法值回退 manual
    invalid = agent_profile_service.save_agent(
        {**doc, "mode": "yolo"}, expected_revision=2)
    assert invalid["mode"] == "manual"

    # 保存 full（自动执行）保留，重读仍是 full
    full = agent_profile_service.save_agent(
        {**doc, "mode": "full"}, expected_revision=3)
    assert full["mode"] == "full"
    assert agent_profile_service.resolve(doc["id"])["mode"] == "full"


def test_reorder_groups_persists(iso_root):
    a = agent_profile_service.create_group("A")
    b = agent_profile_service.create_group("B")
    c = agent_profile_service.create_group("C")

    reordered = agent_profile_service.reorder_groups([c["id"], a["id"], b["id"]])
    assert [g["id"] for g in reordered] == [c["id"], a["id"], b["id"]]
    assert [g["id"] for g in agent_profile_service.list_groups()] == [
        c["id"], a["id"], b["id"]]

    agent_profile_service.reorder_groups([b["id"]])
    assert [g["id"] for g in agent_profile_service.list_groups()] == [
        b["id"], c["id"], a["id"]]

    assert agent_profile_service.reorder_groups([]) is not None


def test_old_profile_without_mode_migrates_to_manual(iso_root):
    # 旧档案无 mode 字段：resolve 时补默认 manual
    doc = agent_profile_service.create_agent("A")
    path = agent_profile_service._path_for(doc["id"])
    raw = json.loads(path.read_text(encoding="utf-8"))
    raw.pop("mode", None)
    path.write_text(json.dumps(raw, ensure_ascii=False), encoding="utf-8")
    assert agent_profile_service.resolve(doc["id"])["mode"] == "manual"
