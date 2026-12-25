"""节点 schema 单一来源：生成文件必须与 bridge/node_schema.py 保持一致。"""
from __future__ import annotations

from pathlib import Path

from bridge import agent_service, node_schema, workflow_chat_service


def test_note_entry_in_schema():
    """NODE_SCHEMA 包含 note 便利贴条目：纯注释节点，category 为 system。"""
    note = next((n for n in node_schema.NODE_SCHEMA if n["type"] == "note"), None)
    assert note is not None, "NODE_SCHEMA 缺少 note 条目"
    assert note["label"] == "便利贴"
    assert note["category"] == "system"
    assert note["default_data"] == {"content": "", "color": "purple", "width": 240, "height": 0}
    # node_types 中也能找到
    assert "note" in node_schema.node_types()


def test_group_entry_in_schema():
    """NODE_SCHEMA 包含 group 分组条目：纯画布组织节点，category 为 system。"""
    group = next((n for n in node_schema.NODE_SCHEMA if n["type"] == "group"), None)
    assert group is not None, "NODE_SCHEMA 缺少 group 条目"
    assert group["label"] == "分组"
    assert group["category"] == "system"
    assert group["default_data"] == {"label": "分组", "width": 520, "height": 360}
    # node_types 中也能找到
    assert "group" in node_schema.node_types()


def test_generated_typescript_in_sync():
    generated = Path(node_schema.__file__).resolve().parent.parent / (
        "web/src/features/workflow/nodeSchema.generated.ts"
    )
    assert generated.is_file(), f"缺少生成文件：{generated}"
    assert generated.read_text(encoding="utf-8") == node_schema.render_typescript()


def test_builtin_tool_lists_are_disjoint_and_complete():
    """默认/可选两份清单与后端注册表双向对账：新增内置工具漏登记任一侧即红。"""
    from bridge import node_schema as _ns
    default = set(_ns._BUILTIN_DEFAULT_TOOLS)
    optional = set(_ns._BUILTIN_OPTIONAL_TOOLS)
    registry = {f"builtin:{name}" for name in agent_service._BUILTIN_TOOLS}
    # 两份清单互斥、无重复登记
    assert not (default & optional), f"同一工具同时出现在默认与可选清单：{default & optional}"
    assert len(default) == len(_ns._BUILTIN_DEFAULT_TOOLS)
    assert len(optional) == len(_ns._BUILTIN_OPTIONAL_TOOLS)
    # 注册表 ⊆ 清单并集（注册了新工具但没进任一清单 → 红）
    missing = registry - (default | optional)
    assert not missing, f"内置工具未登记到 node_schema 默认/可选清单：{sorted(missing)}"
    # 清单 ⊆ 注册表（清单里写了不存在的工具名 → 红）
    extra = (default | optional) - registry
    assert not extra, f"清单中存在注册表没有的内置工具：{sorted(extra)}"


def test_agent_default_tools_are_the_default_list():
    """agent 节点 default_data.tools 的内置部分必须等于默认清单（可选工具不得默认勾上）。"""
    tools = set(node_schema.default_data("agent")["tools"])
    builtin_part = {t for t in tools if t.startswith("builtin:")}
    assert builtin_part == set(node_schema._BUILTIN_DEFAULT_TOOLS), (
        f"agent 节点默认勾选的内置工具与 _BUILTIN_DEFAULT_TOOLS 不一致："
        f"{sorted(builtin_part)} vs {sorted(set(node_schema._BUILTIN_DEFAULT_TOOLS))}"
    )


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
