"""画布 Agent 的上下文构建与错误类型。

真正执行工具循环、生成建议单的是 ``workflow_agent_service``；这里只负责把
当前画布、节点 schema、最近运行结果压缩成模型可读的上下文。
"""
from __future__ import annotations

import json

from . import node_schema, workflow_service

_MAX_CONTEXT = 24000
_MAX_NODE_JSON = 1200
_MAX_RUN_NODES = 8


class WorkflowChatError(Exception):
    def __init__(self, code: str, message: str = ""):
        self.code = code
        self.message = message
        super().__init__(f"{code}: {message}")


def _clip(text: str, limit: int) -> str:
    text = str(text or "")
    return text if len(text) <= limit else text[:limit] + "…"


def _node_label(type_name: str) -> str:
    item = node_schema.get_node(type_name)
    return str(item.get("label") or type_name) if item else type_name


def _schema_text() -> str:
    lines = []
    for item in node_schema.NODE_SCHEMA:
        required = node_schema.NODE_REQUIRED_FIELDS.get(item["type"], ())
        required_text = "、".join(label for _, label in required) or "无"
        keys = "、".join(str(key) for key in item["default_data"].keys())
        lines.append(
            f"- {item['type']}（{item['label']}，{item['category']}）"
            f" 必填：{required_text}；默认字段：{keys}"
        )
    return "\n".join(lines)


def _workflow_text(workflow: dict) -> str:
    nodes = workflow.get("nodes") if isinstance(workflow.get("nodes"), list) else []
    edges = workflow.get("edges") if isinstance(workflow.get("edges"), list) else []
    variables = workflow.get("variables") if isinstance(workflow.get("variables"), list) else []

    node_lines = []
    for node in nodes:
        if not isinstance(node, dict):
            continue
        nid = str(node.get("id") or "")
        ntype = str(node.get("type") or "")
        data = node.get("data") if isinstance(node.get("data"), dict) else {}
        try:
            masked = workflow_service._mask_secrets(data)
            data_text = json.dumps(masked, ensure_ascii=False)
        except (TypeError, ValueError):
            data_text = "{}"
        node_lines.append(
            f"- {nid} | {ntype}（{_node_label(ntype)}）| "
            f"位置({node.get('x', 0)}, {node.get('y', 0)}) | "
            f"data={_clip(data_text, _MAX_NODE_JSON)}"
        )

    edge_lines = [
        f"- {str(e.get('source') or '')} → {str(e.get('target') or '')}"
        + (f"（{e.get('sourceHandle')}）" if e.get("sourceHandle") else "")
        for e in edges if isinstance(e, dict)
    ]

    var_lines = [
        f"- {v.get('name')}（{v.get('type') or 'string'}）"
        for v in variables if isinstance(v, dict)
    ]

    parts = [
        f"工作流：{workflow.get('name') or ''}（id={workflow.get('id') or ''}，"
        f"revision={workflow.get('revision') or 1}）",
        f"节点（{len(nodes)}）：\n" + ("\n".join(node_lines) or "（无）"),
        f"连线（{len(edges)}）：\n" + ("\n".join(edge_lines) or "（无）"),
        f"画布局部变量（{len(variables)}）：\n" + ("\n".join(var_lines) or "（无）"),
    ]
    return "\n\n".join(parts)


def _latest_run_text(workflow_id: str) -> str:
    try:
        runs = workflow_service.list_runs(workflow_id)
        if not runs:
            return ""
        run = workflow_service.get_run_status(str(runs[0].get("run_id") or ""))
    except Exception:  # noqa: BLE001 —— 运行记录只是辅助上下文
        return ""
    if not isinstance(run, dict):
        return ""
    status = str(run.get("status") or "")
    if not status:
        return ""
    lines = [f"最近一次运行：{status}（run_id={run.get('run_id') or ''}）"]
    nodes = run.get("nodes") if isinstance(run.get("nodes"), dict) else {}
    failed = [
        (nid, rec) for nid, rec in nodes.items()
        if isinstance(rec, dict) and str(rec.get("status") or "") in {"failed", "cancelled"}
    ]
    for nid, rec in failed[:_MAX_RUN_NODES]:
        error = rec.get("error")
        if isinstance(error, dict):
            error = error.get("message") or error.get("code") or error
        lines.append(f"- {nid}（{rec.get('type') or ''}）失败：{_clip(str(error or ''), 600)}")
    if not failed:
        lines.append("- 没有失败节点")
    return "\n".join(lines)


def build_context(workflow: dict, workflow_id: str = "") -> str:
    """构建一次对话的只读上下文，控制总长度避免挤占上下文窗口。"""
    parts = [
        "【节点类型 schema】\n" + _schema_text(),
        "【当前工作流】\n" + _workflow_text(workflow),
    ]
    run_text = _latest_run_text(str(workflow_id or workflow.get("id") or ""))
    if run_text:
        parts.append("【最近运行】\n" + run_text)
    return _clip("\n\n".join(parts), _MAX_CONTEXT)



