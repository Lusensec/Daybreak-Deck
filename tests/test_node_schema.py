"""节点 schema 单一来源：生成文件必须与 bridge/node_schema.py 保持一致。"""
from __future__ import annotations

from pathlib import Path

from bridge import node_schema, workflow_chat_service


def test_generated_typescript_in_sync():
    generated = Path(node_schema.__file__).resolve().parent.parent / (
        "web/src/features/workflow/nodeSchema.generated.ts"
    )
    assert generated.is_file(), f"缺少生成文件：{generated}"
    assert generated.read_text(encoding="utf-8") == node_schema.render_typescript()


def test_schema_covers_all_frontend_node_types():
    types = node_schema.node_types()
    assert len(types) == len(set(types))
    assert "start" in types and "end" in types
    assert "agent" in types and "workflow" in types


def test_api_shape_matches_frontend_fields():
    api = node_schema.as_api()
    assert api["order"] == node_schema.NODE_ORDER
    by_type = {item["type"]: item for item in api["nodes"]}
    agent = by_type["agent"]
    assert agent["label"] == "Agent"
    assert agent["category"] == "preferred"
    assert isinstance(agent["default_data"], dict)
    assert {"prompt", "tools", "knowledge"} <= set(agent["default_data"])
    assert {"name": "prompt", "label": "任务提示词"} in agent["required_fields"]


def test_chat_context_contains_schema_and_workflow():
    wf = {
        "id": "context-test",
        "name": "助手上下文",
        "revision": 3,
        "nodes": [{"id": "n1", "type": "start", "x": 0, "y": 0, "data": {}}],
        "edges": [],
        "variables": [],
    }
    context = workflow_chat_service.build_context(wf, "context-test")
    assert "节点类型 schema" in context
    assert "start" in context and "agent" in context
    assert wf["name"] in context
    assert "revision=3" in context
