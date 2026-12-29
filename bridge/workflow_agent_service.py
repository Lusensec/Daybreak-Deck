"""画布 Agent：可生成结构化修改建议，由用户确认后应用。

设计原则：
  - Agent 只修改会话内的草稿，不直接写磁盘；
  - finish_proposal 生成建议单，前端展示差异并由用户点击应用；
  - 应用时带 revision 乐观并发校验，写入前自动保存快照，支持撤销；
  - 所有工具只暴露画布结构操作，不允许读写任意文件或执行命令。
"""
from __future__ import annotations

import copy
import json
import re
import threading
import time
import uuid

from . import (knowledge_service, llm_service, node_schema, skill_service,
               upload_service, workflow_chat_service, workflow_service)
# 画布浏览器页面只读：browser_automation 依赖 native_browser（pythonnet/WebView2），
# 仅在实际调用时延迟导入，避免非 Windows 环境或无 UI 线程时影响服务导入

_MAX_STEPS = 12
_MAX_NODES = 200
_MAX_EDGES = 400
_MAX_VARIABLES = 100
_MAX_HISTORY = 16
_SESSION_TTL = 2 * 60 * 60
_MAX_SESSIONS = 200
_TOTAL_TIMEOUT = 180.0
_CALL_TIMEOUT = 90.0
_MAX_ATTACHMENTS = 4
_MAX_SKILL_CONTENT = 12000
# get_canvas_page 各视图的截断上限（html 视图默认更宽，便于定位整段源码）
_CANVAS_PAGE_MAX_CHARS = 4000
_CANVAS_PAGE_HTML_MAX_CHARS = 8000

# 画布 Agent 附件白名单：图片 / 文本 / PDF / Office；音频、视频、可执行文件一律拒绝
_ATTACHMENT_IMAGE_EXTS = frozenset({".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"})
_ATTACHMENT_TEXT_EXTS = frozenset({".txt", ".md", ".json", ".csv", ".yaml", ".yml", ".log"})
_ATTACHMENT_DOC_EXTS = frozenset({
    ".pdf", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx",
})
_ATTACHMENT_EXTS = _ATTACHMENT_IMAGE_EXTS | _ATTACHMENT_TEXT_EXTS | _ATTACHMENT_DOC_EXTS

WorkflowChatError = workflow_chat_service.WorkflowChatError

_SESSIONS: dict[str, dict] = {}

# in-flight conversation registry: request_id -> {"cancel_event", "workflow_id"};
# the frontend Stop button triggers cancellation via workflow.agent.cancel,
# and the canvas Agent terminates between rounds / during model stream reads
_inflight_lock = threading.Lock()
_inflight: dict[str, dict] = {}


def cancel(request_id: str, workflow_id: str = "") -> dict:
    # stop an in-flight canvas Agent conversation; return CHAT_CANCEL_NOT_FOUND if it does not exist or has already ended
    rid = str(request_id or "").strip()
    if not rid:
        raise WorkflowChatError("CHAT_CANCEL_NOT_FOUND", "request does not exist or has already ended")
    with _inflight_lock:
        item = _inflight.get(rid)
        if item is None:
            raise WorkflowChatError("CHAT_CANCEL_NOT_FOUND", "request does not exist or has already ended")
        if workflow_id and item.get("workflow_id") != workflow_id:
            raise WorkflowChatError("CHAT_CANCEL_MISMATCH", "request does not match the current conversation")
        item["cancel_event"].set()
    return {"ok": True, "request_id": rid}


_VARIABLE_NAME_RE = re.compile(r"^[A-Za-z_\u4e00-\u9fff][A-Za-z0-9_\u4e00-\u9fff]*$")
_VALID_VAR_TYPES = {"string", "number", "boolean", "array", "object"}


# ---------------------------------------------------------------- 会话管理
def _now() -> float:
    return time.time()


def _prune_sessions() -> None:
    cutoff = _now() - _SESSION_TTL
    for key, session in list(_SESSIONS.items()):
        if float(session.get("updated_at") or 0) < cutoff:
            _SESSIONS.pop(key, None)
    if len(_SESSIONS) > _MAX_SESSIONS:
        oldest = sorted(_SESSIONS.items(), key=lambda kv: float(kv[1].get("updated_at") or 0))
        for key, _ in oldest[: len(_SESSIONS) - _MAX_SESSIONS]:
            _SESSIONS.pop(key, None)


def _session_key(workflow_id: str, session_id: str) -> str:
    return f"{workflow_id}::{session_id}"


def _get_session(workflow_id: str, session_id: str) -> dict | None:
    return _SESSIONS.get(_session_key(workflow_id, session_id))


# ---------------------------------------------------------------- 会话选项
def _default_options() -> dict:
    return {"reasoning_effort": "", "skills": [], "knowledge_bases": [], "mode": "manual"}


def _normalize_mode(value) -> str:
    """执行模式：只读 / 手动审批 / 自动执行；留空按手动处理。"""
    text = str(value or "").strip().lower()
    if not text:
        return "manual"
    if text not in ("read", "manual", "auto"):
        raise WorkflowChatError(
            "CHAT_OPTION_INVALID", "mode 必须是 read / manual / auto 之一")
    return text


def _normalize_effort(value) -> str:
    """思考等级：留空表示使用默认；非法值直接拒绝，避免静默退回默认。"""
    text = str(value or "").strip().lower()
    if not text:
        return ""
    allowed = tuple(getattr(llm_service, "_REASONING_EFFORTS", ()))
    if text not in allowed:
        raise WorkflowChatError(
            "CHAT_OPTION_INVALID",
            "reasoning_effort 必须是 " + " / ".join(allowed) + " 之一",
        )
    return text


def _normalize_id_list(value, label: str) -> list:
    """字符串 ID 列表：去空、去重并保持原顺序。"""
    if value is None:
        return []
    if isinstance(value, str):
        value = [value]
    if not isinstance(value, list):
        raise WorkflowChatError("CHAT_OPTION_INVALID", f"{label} 必须是字符串数组")
    out: list = []
    seen: set = set()
    for item in value:
        key = str(item or "").strip()
        if not key or key in seen:
            continue
        seen.add(key)
        out.append(key)
    return out


def _normalize_incoming_options(raw) -> dict:
    """校验并规整本轮传入的 options；未出现的字段不参与更新。"""
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        raise WorkflowChatError("CHAT_OPTION_INVALID", "options 必须是对象")
    out: dict = {}
    if "reasoning_effort" in raw:
        out["reasoning_effort"] = _normalize_effort(raw.get("reasoning_effort"))
    if "skills" in raw:
        out["skills"] = _normalize_id_list(raw.get("skills"), "skills")
    if "knowledge_bases" in raw:
        out["knowledge_bases"] = _normalize_id_list(raw.get("knowledge_bases"), "knowledge_bases")
    if "mode" in raw:
        out["mode"] = _normalize_mode(raw.get("mode"))
    return out


def _merge_options(saved, incoming: dict) -> dict:
    """同一会话未传的字段沿用已保存值，传了则按字段更新。"""
    out = _default_options()
    if isinstance(saved, dict):
        if "reasoning_effort" in saved:
            out["reasoning_effort"] = str(saved.get("reasoning_effort") or "")
        if isinstance(saved.get("skills"), list):
            out["skills"] = [str(x) for x in saved["skills"] if str(x or "").strip()]
        if isinstance(saved.get("knowledge_bases"), list):
            out["knowledge_bases"] = [str(x) for x in saved["knowledge_bases"]
                                      if str(x or "").strip()]
        if "mode" in saved:
            try:
                out["mode"] = _normalize_mode(saved.get("mode"))
            except WorkflowChatError:
                # 历史会话里若残留非法模式，回退到手动，避免整轮对话失败
                out["mode"] = "manual"
    for key, value in incoming.items():
        if key in out:
            out[key] = value
    return out


def _load_skill_items(ids: list) -> list:
    """读取已启用技能的名称/描述；任一缺失都报错，不能静默忽略。"""
    items: list = []
    missing: list = []
    for skill_id in ids:
        try:
            detail = skill_service.get_skill(skill_id)
        except skill_service.SkillError:
            missing.append(skill_id)
            continue
        items.append({
            "id": skill_id,
            "name": str(detail.get("name") or skill_id),
            "description": str(detail.get("description") or ""),
        })
    if missing:
        raise WorkflowChatError("CHAT_OPTION_INVALID", f"技能不存在：{', '.join(missing)}")
    return items


def _load_knowledge_items(ids: list) -> tuple[list, list]:
    """校验知识库存在性并解析路径；返回 (展示项, 检索路径)。"""
    if not ids:
        return [], []
    known = {
        str(item.get("id") or ""): item
        for item in knowledge_service.list_bases() if isinstance(item, dict)
    }
    missing = [base_id for base_id in ids if base_id not in known]
    if missing:
        raise WorkflowChatError("CHAT_OPTION_INVALID", f"知识库不存在：{', '.join(missing)}")
    try:
        raw_paths = knowledge_service.base_paths(ids)
    except knowledge_service.KnowledgeError as e:
        raise WorkflowChatError(
            "CHAT_OPTION_INVALID", e.message or f"知识库不存在：{', '.join(missing or ids)}"
        ) from None
    paths = [str(p) for p in (raw_paths or []) if str(p or "").strip()]
    items = [{
        "id": base_id,
        "name": str(known[base_id].get("name") or base_id),
        "description": str(known[base_id].get("description") or ""),
    } for base_id in ids]
    return items, paths


# ---------------------------------------------------------------- 附件校验
def _attachment_type(path) -> str:
    suffix = path.suffix.lower()
    if suffix in _ATTACHMENT_IMAGE_EXTS:
        return "image"
    if suffix in _ATTACHMENT_TEXT_EXTS:
        return "text"
    return "file"


def _prepare_attachments(raw) -> list:
    """校验本轮附件：最多 4 个，必须位于 data/uploads/agent 且类型在白名单内。"""
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise WorkflowChatError("CHAT_ATTACHMENT_INVALID", "attachments 必须是数组")
    if not raw:
        return []
    if len(raw) > _MAX_ATTACHMENTS:
        raise WorkflowChatError("CHAT_ATTACHMENT_INVALID", f"附件最多 {_MAX_ATTACHMENTS} 个")
    safe: list = []
    for item in raw:
        if not isinstance(item, dict):
            raise WorkflowChatError("CHAT_ATTACHMENT_INVALID", "附件格式无效")
        value = str(item.get("value") or "").strip()
        if not value:
            raise WorkflowChatError("CHAT_ATTACHMENT_INVALID", "附件缺少文件路径")
        try:
            path = upload_service.resolve_upload_path(value)
        except upload_service.UploadError as e:
            raise WorkflowChatError(
                "CHAT_ATTACHMENT_INVALID", e.message or "附件路径无效") from None
        if path.suffix.lower() not in _ATTACHMENT_EXTS:
            raise WorkflowChatError("CHAT_ATTACHMENT_INVALID", f"不支持的附件类型：{path.name}")
        safe.append({
            "name": str(item.get("name") or "").strip() or path.name,
            "type": str(item.get("type") or "").strip() or _attachment_type(path),
            "value": str(path),
        })
    return safe


# ---------------------------------------------------------------- 草稿操作
def _clip(text: str, limit: int) -> str:
    text = str(text or "")
    return text if len(text) <= limit else text[:limit] + "…"


def _node_label(type_name: str) -> str:
    item = node_schema.get_node(type_name)
    return str(item.get("label") or type_name) if item else type_name


def _masked_data(data) -> dict:
    try:
        masked = workflow_service._mask_secrets(data if isinstance(data, dict) else {})
        return masked if isinstance(masked, dict) else {}
    except Exception:  # noqa: BLE001
        return {}


def _draft_json(draft: dict) -> dict:
    nodes = []
    for node in draft.get("nodes") or []:
        if not isinstance(node, dict):
            continue
        data = _masked_data(node.get("data"))
        nodes.append({
            "id": str(node.get("id") or ""),
            "type": str(node.get("type") or ""),
            "label": _node_label(str(node.get("type") or "")),
            "x": node.get("x", 0),
            "y": node.get("y", 0),
            "data": json.loads(_clip(json.dumps(data, ensure_ascii=False), 1600)),
        })
    edges = [
        {
            "id": str(e.get("id") or ""),
            "source": str(e.get("source") or ""),
            "target": str(e.get("target") or ""),
            "source_handle": str(e.get("sourceHandle") or ""),
        }
        for e in (draft.get("edges") or []) if isinstance(e, dict)
    ]
    return {
        "revision": int(draft.get("revision") or 1),
        "nodes": nodes,
        "edges": edges,
        "variables": draft.get("variables") if isinstance(draft.get("variables"), list) else [],
    }


def _schema_json() -> dict:
    nodes = []
    for item in node_schema.NODE_SCHEMA:
        nodes.append({
            "type": item["type"],
            "label": item["label"],
            "category": item["category"],
            "required_fields": [
                {"name": name, "label": label}
                for name, label in node_schema.NODE_REQUIRED_FIELDS.get(item["type"], ())
            ],
            "default_keys": list(item["default_data"].keys()),
        })
    return {"nodes": nodes, "order": list(node_schema.NODE_ORDER)}


def _find_node(draft: dict, node_id: str) -> dict | None:
    for node in draft.get("nodes") or []:
        if isinstance(node, dict) and str(node.get("id")) == str(node_id):
            return node
    return None


def _next_position(draft: dict) -> tuple[float, float]:
    nodes = [n for n in (draft.get("nodes") or []) if isinstance(n, dict)]
    if not nodes:
        return 120.0, 120.0
    max_x = max(float(n.get("x") or 0) for n in nodes)
    avg_y = sum(float(n.get("y") or 0) for n in nodes) / len(nodes)
    return max_x + 320.0, max(80.0, avg_y)


def _op_add_node(draft: dict, args: dict) -> dict:
    type_name = str(args.get("type") or "").strip()
    spec = node_schema.get_node(type_name)
    if not spec:
        raise WorkflowChatError("TOOL_INVALID_TYPE", f"未知节点类型：{type_name}")
    nodes = draft.setdefault("nodes", [])
    if len(nodes) >= _MAX_NODES:
        raise WorkflowChatError("TOOL_TOO_MANY_NODES", f"节点数量超过上限 {_MAX_NODES}")
    extra = args.get("data") if isinstance(args.get("data"), dict) else {}
    data = copy.deepcopy(spec["default_data"])
    data.update(copy.deepcopy(extra))
    x, y = _next_position(draft)
    if isinstance(args.get("x"), (int, float)):
        x = float(args["x"])
    if isinstance(args.get("y"), (int, float)):
        y = float(args["y"])
    node = {
        "id": f"n_{uuid.uuid4().hex[:10]}",
        "type": type_name,
        "x": x,
        "y": y,
        "data": data,
    }
    nodes.append(node)
    return {"ok": True, "node_id": node["id"], "node": {
        "id": node["id"], "type": type_name, "label": spec["label"], "x": x, "y": y,
    }}


def _op_update_node(draft: dict, args: dict) -> dict:
    node = _find_node(draft, str(args.get("node_id") or ""))
    if not node:
        raise WorkflowChatError("TOOL_NODE_NOT_FOUND", f"节点不存在：{args.get('node_id')}")
    data = args.get("data")
    if data is not None and not isinstance(data, dict):
        raise WorkflowChatError("TOOL_INVALID_ARGS", "data 必须是对象")
    if isinstance(data, dict):
        current = node.get("data") if isinstance(node.get("data"), dict) else {}
        current.update(copy.deepcopy(data))
        node["data"] = current
    if isinstance(args.get("x"), (int, float)):
        node["x"] = float(args["x"])
    if isinstance(args.get("y"), (int, float)):
        node["y"] = float(args["y"])
    return {"ok": True, "node_id": node["id"], "node": {
        "id": node["id"], "type": node.get("type"), "x": node.get("x"), "y": node.get("y"),
    }}


def _op_delete_node(draft: dict, args: dict) -> dict:
    node_id = str(args.get("node_id") or "")
    nodes = [n for n in (draft.get("nodes") or []) if isinstance(n, dict)]
    if not any(str(n.get("id")) == node_id for n in nodes):
        raise WorkflowChatError("TOOL_NODE_NOT_FOUND", f"节点不存在：{node_id}")
    draft["nodes"] = [n for n in nodes if str(n.get("id")) != node_id]
    edges = [e for e in (draft.get("edges") or []) if isinstance(e, dict)]
    kept = [e for e in edges
            if str(e.get("source")) != node_id and str(e.get("target")) != node_id]
    draft["edges"] = kept
    return {"ok": True, "node_id": node_id, "removed_edges": len(edges) - len(kept)}


def _op_connect(draft: dict, args: dict) -> dict:
    source = str(args.get("source") or "").strip()
    target = str(args.get("target") or "").strip()
    if not source or not target:
        raise WorkflowChatError("TOOL_INVALID_ARGS", "source 和 target 不能为空")
    if source == target:
        raise WorkflowChatError("TOOL_INVALID_ARGS", "不允许节点自连")
    for nid in (source, target):
        if not _find_node(draft, nid):
            raise WorkflowChatError("TOOL_NODE_NOT_FOUND", f"节点不存在：{nid}")
    edges = draft.setdefault("edges", [])
    if len(edges) >= _MAX_EDGES:
        raise WorkflowChatError("TOOL_TOO_MANY_EDGES", f"连线数量超过上限 {_MAX_EDGES}")
    handle = str(args.get("source_handle") or "")
    for edge in edges:
        if not isinstance(edge, dict):
            continue
        if (str(edge.get("source")) == source and str(edge.get("target")) == target
                and str(edge.get("sourceHandle") or "") == handle):
            return {"ok": True, "edge_id": edge.get("id"), "duplicated": True}
    edge = {"id": f"e_{uuid.uuid4().hex[:10]}", "source": source, "target": target}
    if handle:
        edge["sourceHandle"] = handle
    edges.append(edge)
    return {"ok": True, "edge_id": edge["id"]}


def _op_disconnect(draft: dict, args: dict) -> dict:
    edge_id = str(args.get("edge_id") or "")
    source = str(args.get("source") or "")
    target = str(args.get("target") or "")
    if not edge_id and not source and not target:
        raise WorkflowChatError("TOOL_INVALID_ARGS", "edge_id / source / target 至少提供一个")
    edges = [e for e in (draft.get("edges") or []) if isinstance(e, dict)]
    kept = []
    for edge in edges:
        match = True
        if edge_id:
            match = str(edge.get("id")) == edge_id
        else:
            if source:
                match = match and str(edge.get("source")) == source
            if target:
                match = match and str(edge.get("target")) == target
        if not match:
            kept.append(edge)
    removed = len(edges) - len(kept)
    draft["edges"] = kept
    return {"ok": True, "removed": removed}


def _op_set_variables(draft: dict, args: dict) -> dict:
    raw = args.get("variables")
    if not isinstance(raw, list):
        raise WorkflowChatError("TOOL_INVALID_ARGS", "variables 必须是数组")
    if len(raw) > _MAX_VARIABLES:
        raise WorkflowChatError("TOOL_TOO_MANY_VARIABLES", f"变量数量超过上限 {_MAX_VARIABLES}")
    cleaned = []
    seen = set()
    for item in raw:
        if not isinstance(item, dict):
            raise WorkflowChatError("TOOL_INVALID_ARGS", "variables 每一项必须是对象")
        name = str(item.get("name") or "").strip()
        if not _VARIABLE_NAME_RE.match(name):
            raise WorkflowChatError("TOOL_INVALID_ARGS", f"变量名非法：{name}")
        if name in seen:
            raise WorkflowChatError("TOOL_INVALID_ARGS", f"变量名重复：{name}")
        seen.add(name)
        vtype = str(item.get("type") or "string")
        if vtype not in _VALID_VAR_TYPES:
            raise WorkflowChatError("TOOL_INVALID_ARGS", f"变量类型非法：{vtype}")
        value = item.get("value")
        try:
            json.dumps(value, ensure_ascii=False)
        except (TypeError, ValueError):
            raise WorkflowChatError("TOOL_INVALID_ARGS", f"变量 {name} 的值不是合法 JSON")
        cleaned.append({
            "name": name,
            "type": vtype,
            "value": value,
            "description": str(item.get("description") or "").strip(),
        })
    draft["variables"] = workflow_service._normalize_variables(cleaned, strict=False)
    return {"ok": True, "count": len(cleaned)}


def _op_auto_layout(draft: dict, _args: dict) -> dict:
    """BFS 深度自动布局；便利贴（note）不参与布局，保留用户摆放位置。"""
    # 布局只处理非 note 节点
    layout_nodes = [
        n for n in (draft.get("nodes") or [])
        if isinstance(n, dict) and str(n.get("type") or "") != "note"
    ]
    nodes = layout_nodes
    edges = [e for e in (draft.get("edges") or []) if isinstance(e, dict)]
    ids = [str(n.get("id")) for n in nodes]
    index = {nid: n for nid, n in zip(ids, nodes)}
    adj = {nid: [] for nid in ids}
    indeg = {nid: 0 for nid in ids}
    for edge in edges:
        s, t = str(edge.get("source") or ""), str(edge.get("target") or "")
        if s in adj and t in indeg:
            adj[s].append(t)
            indeg[t] += 1

    depth: dict[str, int] = {}
    queue = [nid for nid in ids
             if str(index[nid].get("type")) == "start"] or [nid for nid in ids if indeg[nid] == 0]
    for nid in queue:
        depth[nid] = 0
    head = 0
    while head < len(queue):
        nid = queue[head]
        head += 1
        for nxt in adj.get(nid, []):
            candidate = depth.get(nid, 0) + 1
            if nxt not in depth or candidate > depth[nxt]:
                depth[nxt] = candidate
                queue.append(nxt)
    max_depth = max(depth.values(), default=0)
    for nid in ids:
        if nid not in depth:
            depth[nid] = max_depth + 1

    groups: dict[int, list[str]] = {}
    for nid in ids:
        groups.setdefault(depth[nid], []).append(nid)
    for d, group in groups.items():
        for idx, nid in enumerate(group):
            index[nid]["x"] = 80 + d * 300
            index[nid]["y"] = 80 + idx * 150
    return {"ok": True, "layers": len(groups)}


def _op_get_workflow(draft: dict, _args: dict) -> dict:
    return {"ok": True, "workflow": _draft_json(draft)}


def _op_get_schema(_draft: dict, _args: dict) -> dict:
    return {"ok": True, "schema": _schema_json()}


def _op_validate(draft: dict, _args: dict) -> dict:
    errors = workflow_service.validate_workflow(draft, check_tools=True)
    return {"ok": not errors, "errors": errors}


# 画布浏览器 DOM 大纲 JS：遍历 body 生成压缩行列表，深度/节点/文本片段均有限制
# 返回行形如 "<缩进><编号> <tag #id .cls data-*=\"…\"> \"文本片段40字\""
# 注意：本脚本经 ExecuteScriptAsync 在页面主框架执行，字符串内的 \\s 是 Python
# 原始字符串中的两个反斜杠 + s，JS 引擎解析为正则 /\\s+/ 的空白类
_CANVAS_PAGE_OUTLINE_JS = r"""
(() => {
  const out = [];
  const SKIP = new Set(['script','style','noscript','template','svg','canvas','video','audio','source','track','map']);
  const MAX_DEPTH = 12;
  const MAX_NODES = 300;
  function visible(el) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return false;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') return false;
    return true;
  }
  function classesOf(el) {
    const raw = String(el.className && el.className.baseVal !== undefined ? el.className.baseVal : (el.className || ''));
    const arr = raw.split(/\s+/).filter(Boolean);
    // 过滤 hash 型（如 .a3b4c5d）/纯数字类名，取前 2 个
    const good = arr.filter(c => {
      if (c === '') return false;
      if (/^[0-9]+$/.test(c)) return false;
      if (/^[a-f0-9]{6,}$/.test(c)) return false;
      if (/^css-[a-f0-9]+$/i.test(c)) return false;
      if (/^[a-z0-9]{8,}$/.test(c) && c !== c.toUpperCase()) return false;
      return true;
    });
    return good.slice(0, 2);
  }
  function selectorHint(el) {
    const parts = [];
    const id = el.id ? String(el.id).trim() : '';
    if (id && !/^[0-9a-f]{8,}$/i.test(id)) parts.push('#' + id);
    else {
      const cls = classesOf(el);
      if (cls.length) parts.push('.' + cls.join('.'));
    }
    if (parts.length === 0) {
      const ds = el.getAttribute('data-role') || el.getAttribute('data-testid')
              || el.getAttribute('data-test') || el.getAttribute('data-qa')
              || el.getAttribute('data-component') || el.getAttribute('data-id')
              || el.getAttribute('data-name');
      if (ds) parts.push('[data-*="' + ds + '"]');
    }
    return parts.join('');
  }
  function textOf(el) {
    const t = (el.textContent || '').replace(/\s+/g, ' ').trim();
    return t.length > 40 ? t.slice(0, 40) + '…' : t;
  }
  function walk(el, depth) {
    if (out.length >= MAX_NODES) return;
    if (depth > MAX_DEPTH) return;
    const tag = (el.tagName || '').toLowerCase();
    if (!tag || tag === 'html') {
      return;
    }
    if (tag === 'body' || SKIP.has(tag)) {
      // body 与 script/style 等不入表，但子节点仍继续递归
      for (const child of el.children) walk(child, depth);
      return;
    }
    if (!visible(el)) {
      // 不可见元素不输出，但其子节点仍可能可见，继续递归
      for (const child of el.children) walk(child, depth + 1);
      return;
    }
    const hint = selectorHint(el);
    const text = textOf(el);
    const line = '  '.repeat(depth) + (out.length + 1) + ' ' + tag + (hint ? ' ' + hint : '') + (text ? ' "' + text + '"' : '');
    out.push(line);
    for (const child of el.children) walk(child, depth + 1);
  }
  const body = document.body;
  if (!body) return [];
  for (const child of body.children) walk(child, 0);
  return out;
})()
"""


def _op_get_canvas_page(workflow_id: str, args: dict) -> dict:
    """只读查看画布浏览器（预览面板）当前页面；不修改页面或画布草稿。

    会话键 `wf::<workflow_id>` 与工作流浏览器节点同源；
    浏览器异常统一转结构化 dict，不向 LLM 循环抛异常。
    """
    from . import browser_automation, native_browser

    tab = f"wf::{workflow_id}"
    if not native_browser.has_session(tab):
        return {
            "ok": False,
            "error": "CANVAS_PAGE_NO_SESSION",
            "message": "画布浏览器未打开：请先在画布工具栏点「显示浏览器预览」并访问目标页面",
        }
    view = str(args.get("view") or "outline").strip()
    if view not in ("outline", "text", "html", "elements"):
        return {
            "ok": False,
            "error": "BAD_VIEW",
            "message": f"view 非法：{view!r}，可选 outline / text / html / elements",
        }
    selector = str(args.get("selector") or "").strip()
    max_chars = args.get("max_chars")
    try:
        info = browser_automation.get_page_info(tab)
    except browser_automation.BrowserAutomationError as e:
        return {"ok": False, "error": e.code, "message": e.message}
    base = {
        "ok": True,
        "url": str(info.get("url") or ""),
        "title": str(info.get("title") or ""),
        "view": view,
    }
    try:
        if view == "outline":
            rows = browser_automation.eval_js(
                tab, _CANVAS_PAGE_OUTLINE_JS, timeout=30)
            if not isinstance(rows, list):
                rows = []
            return {
                **base,
                "outline": rows,
                "note": (
                    "大纲不含 shadow DOM 与跨源 iframe；虚拟列表仅含已渲染元素；"
                    "优先用 #id / [data-*=…] / 有意义 class 写选择器"
                ),
            }
        if view == "text":
            if selector:
                raw = str(browser_automation.extract(
                    tab, selector, "text", timeout=15).get("value") or "")
            else:
                raw = str(browser_automation.eval_js(
                    tab, "document.body ? document.body.innerText : ''",
                    timeout=15) or "")
            limit = int(max_chars) if max_chars else _CANVAS_PAGE_MAX_CHARS
            truncated = len(raw) > limit
            return {**base, "text": (raw[:limit] + "…") if truncated else raw,
                    "truncated": truncated}
        if view == "html":
            if selector:
                raw = str(browser_automation.extract(
                    tab, selector, "html", timeout=15).get("value") or "")
            else:
                raw = str(browser_automation.eval_js(
                    tab, "document.documentElement.outerHTML",
                    timeout=30) or "")
            limit = int(max_chars) if max_chars else _CANVAS_PAGE_HTML_MAX_CHARS
            truncated = len(raw) > limit
            return {**base, "html": (raw[:limit] + "…") if truncated else raw,
                    "truncated": truncated}
        # view == "elements"
        query = str(args.get("query") or "").strip()
        items = browser_automation.pick_elements(tab, query, limit=50)
        return {
            **base,
            "elements": items,
            "note": (
                "i 为编号，x/y 为元素中心视口坐标；用 query 过滤可缩小范围；"
                "写选择器请优先参考 outline 视图"
            ),
        }
    except browser_automation.BrowserAutomationError as e:
        return {"ok": False, "error": e.code, "message": e.message}


def _canvas_browser_status_line(workflow_id: str) -> str:
    """画布浏览器状态提示行；每轮现读，读取失败一律降级为「未打开」文案。"""
    from . import browser_automation, native_browser

    tab = f"wf::{workflow_id}"
    try:
        if native_browser.has_session(tab):
            info = browser_automation.get_page_info(tab)
            title = str(info.get("title") or "")
            url = str(info.get("url") or "")
            return f"画布浏览器当前页面：{title} {url}".rstrip()
    except Exception:  # noqa: BLE001 —— 状态注入绝不影响对话主流程
        pass
    return ("画布浏览器未打开。若用户提及画布浏览器中的页面，"
            "可调用 get_canvas_page 查看（未打开时会提示先打开预览面板）。")


def _edge_key(edge: dict) -> tuple[str, str, str]:
    return (
        str(edge.get("source") or ""),
        str(edge.get("target") or ""),
        str(edge.get("sourceHandle") or ""),
    )


def _diff(base: dict, draft: dict) -> dict:
    base_nodes = {str(n.get("id")): n for n in (base.get("nodes") or []) if isinstance(n, dict)}
    draft_nodes = {str(n.get("id")): n for n in (draft.get("nodes") or []) if isinstance(n, dict)}
    added_nodes, updated_nodes, removed_nodes = [], [], []
    changes: list[str] = []

    for nid, node in draft_nodes.items():
        if nid not in base_nodes:
            added_nodes.append(nid)
            changes.append(f"新增节点：{_node_label(str(node.get('type')))}（{node.get('type')}）")
        else:
            old = base_nodes[nid]
            if (old.get("data") != node.get("data")
                    or old.get("x") != node.get("x") or old.get("y") != node.get("y")):
                updated_nodes.append(nid)
                changes.append(f"修改节点：{_node_label(str(node.get('type')))}（{nid}）")
    for nid, node in base_nodes.items():
        if nid not in draft_nodes:
            removed_nodes.append(nid)
            changes.append(f"删除节点：{_node_label(str(node.get('type')))}（{nid}）")

    base_edges = {_edge_key(e) for e in (base.get("edges") or []) if isinstance(e, dict)}
    draft_edges = {_edge_key(e) for e in (draft.get("edges") or []) if isinstance(e, dict)}
    added_edges = [list(k) for k in draft_edges - base_edges]
    removed_edges = [list(k) for k in base_edges - draft_edges]
    for edge in draft_edges - base_edges:
        changes.append(f"新增连线：{edge[0]} → {edge[1]}")
    for edge in base_edges - draft_edges:
        changes.append(f"删除连线：{edge[0]} → {edge[1]}")

    variables_changed = base.get("variables") != draft.get("variables")
    if variables_changed:
        changes.append("画布局部变量已更新")

    return {
        "changes": changes[:60],
        "stats": {
            "added_nodes": len(added_nodes),
            "updated_nodes": len(updated_nodes),
            "removed_nodes": len(removed_nodes),
            "added_edges": len(added_edges),
            "removed_edges": len(removed_edges),
            "variables_changed": variables_changed,
        },
        "added_nodes": added_nodes,
        "updated_nodes": updated_nodes,
        "removed_nodes": removed_nodes,
        "added_edges": added_edges,
        "removed_edges": removed_edges,
    }


def _public_proposal(proposal: dict) -> dict:
    return {
        "id": proposal["id"],
        "summary": proposal["summary"],
        "base_revision": proposal["base_revision"],
        "can_apply": proposal["can_apply"],
        "errors": proposal["errors"],
        "diff": proposal["diff"],
        "applied": bool(proposal.get("applied")),
        "undone": bool(proposal.get("undone")),
        "stale": bool(proposal.get("stale")),
        "auto_applied": bool(proposal.get("auto_applied")),
        "auto_apply_error": str(proposal.get("auto_apply_error") or ""),
    }


TOOLS = [
    {
        "type": "function",
        "function": {
            "name": "get_workflow",
            "description": "读取当前草稿的节点、连线、变量和位置。修改前后都可以调用以核对状态。",
            "parameters": {"type": "object", "properties": {}},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "get_node_schema",
            "description": "读取所有可用节点类型的分类、必填字段和默认字段。",
            "parameters": {"type": "object", "properties": {}},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "add_node",
            "description": "向草稿添加一个节点；不传 data 时使用该类型的默认参数。",
            "parameters": {
                "type": "object",
                "properties": {
                    "type": {"type": "string", "description": "节点类型，例如 agent、http、browser_open"},
                    "x": {"type": "number"},
                    "y": {"type": "number"},
                    "data": {"type": "object", "description": "需要覆盖的节点参数"},
                },
                "required": ["type"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "update_node",
            "description": "更新节点参数或位置；data 会与现有参数做一层合并。",
            "parameters": {
                "type": "object",
                "properties": {
                    "node_id": {"type": "string"},
                    "data": {"type": "object"},
                    "x": {"type": "number"},
                    "y": {"type": "number"},
                },
                "required": ["node_id"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "delete_node",
            "description": "删除节点，并同时删除与它相连的连线。",
            "parameters": {
                "type": "object",
                "properties": {"node_id": {"type": "string"}},
                "required": ["node_id"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "connect_nodes",
            "description": "连接两个节点；重复连线会直接返回已有连线。",
            "parameters": {
                "type": "object",
                "properties": {
                    "source": {"type": "string"},
                    "target": {"type": "string"},
                    "source_handle": {"type": "string"},
                },
                "required": ["source", "target"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "disconnect_nodes",
            "description": "按 edge_id 或 source/target 删除连线。",
            "parameters": {
                "type": "object",
                "properties": {
                    "edge_id": {"type": "string"},
                    "source": {"type": "string"},
                    "target": {"type": "string"},
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "set_variables",
            "description": "整体替换画布局部变量列表。",
            "parameters": {
                "type": "object",
                "properties": {
                    "variables": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "name": {"type": "string"},
                                "type": {"type": "string", "enum": sorted(_VALID_VAR_TYPES)},
                                "value": {},
                                "description": {"type": "string"},
                            },
                            "required": ["name"],
                        },
                    },
                },
                "required": ["variables"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "auto_layout",
            "description": "按拓扑层级重新摆放所有节点，避免重叠。",
            "parameters": {"type": "object", "properties": {}},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "validate_draft",
            "description": "校验当前草稿的结构、连线、变量引用和工具配置，返回错误列表。",
            "parameters": {"type": "object", "properties": {}},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "get_canvas_page",
            "description": (
                "只读查看画布浏览器（预览面板）里当前打开的页面，不会修改页面或画布草稿。"
                "配置 browser_click / browser_extract 节点参数时，用它到画布浏览器当前页面里"
                "查找选择器；找不到元素时换 view=elements 或 outline 查看。"
                "若用户提及画布浏览器中的页面而你看不到，可调用它了解现状。"
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "view": {
                        "type": "string",
                        "enum": ["outline", "text", "html", "elements"],
                        "description": (
                            "outline=压缩 DOM 大纲（默认，用于找选择器）；text=正文文本；"
                            "html=源码截断；elements=视口内可点击元素清单（配 query 过滤）。"
                        ),
                    },
                    "selector": {
                        "type": "string",
                        "description": "CSS 选择器；配合 text/html 视图做定点提取（该元素的文本/内部 HTML）。",
                    },
                    "query": {
                        "type": "string",
                        "description": "elements 视图的关键词过滤（文本/alt/aria-label/标题/类名，不区分大小写）。",
                    },
                    "max_chars": {
                        "type": "number",
                        "description": "结果截断上限，默认 4000（html 视图默认 8000）。",
                    },
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "finish_proposal",
            "description": "提交修改建议给用户确认。只有在草稿已经满足需求时调用。",
            "parameters": {
                "type": "object",
                "properties": {
                    "summary": {"type": "string", "description": "用中文概括这次修改"},
                },
                "required": ["summary"],
            },
        },
    },
]


_SKILL_LOAD_TOOL = {
    "type": "function",
    "function": {
        "name": "skill_load",
        "description": "读取已启用技能的完整指令正文，并返回随技能附带的文件列表。",
        "parameters": {
            "type": "object",
            "properties": {"id": {"type": "string", "description": "技能 ID"}},
            "required": ["id"],
        },
    },
}


# 只读模式保留的基础工具；写工具与 finish_proposal 一律不暴露、也不允许执行
_READ_ONLY_TOOL_NAMES = frozenset({
    "get_workflow", "get_node_schema", "validate_draft", "get_canvas_page",
})
_WRITE_TOOL_NAMES = frozenset({
    "add_node", "update_node", "delete_node", "connect_nodes", "disconnect_nodes",
    "set_variables", "auto_layout",
})
_READ_ONLY_FORBIDDEN_NAMES = _WRITE_TOOL_NAMES | {"finish_proposal"}


def _build_tools(options: dict, knowledge_tool: dict | None) -> list:
    """基础画布工具 + 按会话选项追加技能/知识库工具。"""
    mode = str((options or {}).get("mode") or "manual")
    if mode == "read":
        # 只读模式：仅保留读取/校验类基础工具，技能与知识库本身只读，继续保留
        tools = [
            item for item in TOOLS
            if str((item.get("function") or {}).get("name") or "") in _READ_ONLY_TOOL_NAMES
        ]
    else:
        tools = list(TOOLS)
    if options.get("skills"):
        tools.append(_SKILL_LOAD_TOOL)
    if knowledge_tool:
        tools.append(knowledge_tool)
    return tools


def _execute_tool(name: str, args: dict, session: dict) -> dict:
    draft = session["draft"]
    mode = str((session.get("options") or {}).get("mode") or "manual")
    # 服务端兜底：即使模型绕过工具清单调用写工具，也只返回错误，草稿保持不变
    if mode == "read" and name in _READ_ONLY_FORBIDDEN_NAMES:
        raise WorkflowChatError("TOOL_READ_ONLY", "当前为只读模式，不能修改画布")
    if name == "get_workflow":
        return _op_get_workflow(draft, args)
    if name == "get_node_schema":
        return _op_get_schema(draft, args)
    if name == "add_node":
        return _op_add_node(draft, args)
    if name == "update_node":
        return _op_update_node(draft, args)
    if name == "delete_node":
        return _op_delete_node(draft, args)
    if name == "connect_nodes":
        return _op_connect(draft, args)
    if name == "disconnect_nodes":
        return _op_disconnect(draft, args)
    if name == "set_variables":
        return _op_set_variables(draft, args)
    if name == "auto_layout":
        return _op_auto_layout(draft, args)
    if name == "validate_draft":
        return _op_validate(draft, args)
    if name == "get_canvas_page":
        return _op_get_canvas_page(str(session.get("workflow_id") or ""), args)
    if name == "finish_proposal":
        return _finish_proposal(session, args)
    if name == "skill_load":
        return _op_skill_load(session, args)
    knowledge_tool_name = str(session.get("knowledge_tool_name") or "")
    if knowledge_tool_name and name == knowledge_tool_name:
        return _op_knowledge_search(session, args)
    raise WorkflowChatError("TOOL_UNKNOWN", f"未知工具：{name}")


def _op_skill_load(session: dict, args: dict) -> dict:
    """按需读取技能正文；只允许加载本会话已启用的技能。"""
    skill_id = str(args.get("id") or "").strip()
    enabled = (session.get("options") or {}).get("skills") or []
    if not skill_id or skill_id not in enabled:
        raise WorkflowChatError("TOOL_SKILL_NOT_ENABLED", f"未启用的技能：{skill_id or '（空）'}")
    try:
        detail = skill_service.get_skill(skill_id)
    except skill_service.SkillError as e:
        raise WorkflowChatError("TOOL_SKILL_NOT_FOUND", e.message or str(e)) from None
    content = str(detail.get("content") or "")
    truncated = len(content) > _MAX_SKILL_CONTENT
    if truncated:
        content = content[:_MAX_SKILL_CONTENT] + "…"
    return {
        "ok": True,
        "id": skill_id,
        "name": str(detail.get("name") or skill_id),
        "content": content,
        "truncated": truncated,
        "files": detail.get("files") if isinstance(detail.get("files"), list) else [],
    }


def _op_knowledge_search(session: dict, args: dict) -> dict:
    """只检索本会话已选中的知识库路径，不触碰未启用的知识库。"""
    paths = [str(p) for p in (session.get("knowledge_paths") or []) if str(p or "").strip()]
    if not paths:
        raise WorkflowChatError("TOOL_KNOWLEDGE_DISABLED", "当前会话未启用知识库")
    query = str(args.get("query") or "").strip()
    try:
        result = knowledge_service.search(paths, query, args.get("top_k") or 5)
    except knowledge_service.KnowledgeError as e:
        raise WorkflowChatError(e.code, e.message) from None
    payload = result if isinstance(result, dict) else {}
    return {"ok": True, **payload}


def _finish_proposal(session: dict, args: dict) -> dict:
    base = session["base"]
    draft = session["draft"]
    errors = workflow_service.validate_workflow(draft, check_tools=True)
    diff = _diff(base, draft)
    if not diff["changes"]:
        return {"ok": False, "errors": ["草稿没有产生任何变化"]}
    proposal = {
        "id": f"p_{uuid.uuid4().hex[:12]}",
        "summary": str(args.get("summary") or "画布修改建议").strip()[:500],
        "base_revision": int(session["base_revision"]),
        "can_apply": not errors,
        "errors": errors,
        "diff": diff,
        "document": copy.deepcopy(draft),
        "applied": False,
        "stale": False,
        "created_at": _now(),
    }
    session["proposal"] = proposal
    return {
        "ok": not errors,
        "proposal_id": proposal["id"],
        "can_apply": proposal["can_apply"],
        "errors": errors,
        "diff": diff,
    }


def _options_prompt(skill_items: list, knowledge_items: list) -> str:
    """把本会话启用的技能/知识库写进系统提示，并提示按需加载。"""
    blocks: list = []
    if skill_items:
        lines = ["已启用技能（需要完整指令时调用 skill_load，参数 id）："]
        for item in skill_items:
            desc = str(item.get("description") or "").strip()
            lines.append(f"- {item.get('name')}（{item.get('id')}）" + (f"：{desc}" if desc else ""))
        blocks.append("\n".join(lines))
    if knowledge_items:
        lines = ["已启用知识库（需要资料时调用 knowledge_search，只检索这些知识库）："]
        for item in knowledge_items:
            desc = str(item.get("description") or "").strip()
            lines.append(f"- {item.get('name')}" + (f"：{desc}" if desc else ""))
        blocks.append("\n".join(lines))
    return "\n\n".join(blocks)


def _system_prompt(draft: dict, workflow_name: str, options: dict | None = None,
                   skill_items: list | None = None,
                   knowledge_items: list | None = None,
                   workflow_id: str = "") -> str:
    context = workflow_chat_service.build_context(draft, str(draft.get("id") or ""))
    extra = _options_prompt(skill_items or [], knowledge_items or [])
    mode = str((options or {}).get("mode") or "manual")
    # 画布浏览器状态每轮现读（不缓存进 session）；读取失败降级为「未打开」文案
    canvas_line = _canvas_browser_status_line(str(workflow_id or ""))
    if mode == "read":
        head = (
            "你是 Daybreak Deck 的画布 Agent，当前处于【只读模式】。"
            "你只能读取和分析画布，不能增删改节点、连线或变量，也不能生成修改建议单。\n\n"
            f"当前工作流：{workflow_name}\n\n"
            "工作规则：\n"
            "1. 先理解用户目标；需求不明确时只问一个最小澄清问题，不要编造业务信息。\n"
            "2. 只能调用 get_workflow、get_node_schema、validate_draft 读取画布现状。\n"
            "3. 如果需要修改，用文字给出具体的修改思路（节点类型、参数、连线方式），由用户自行操作。\n"
            "4. 不要调用任何写工具，也不要声称已经修改画布或提交了建议。\n"
            "5. 只能使用 schema 中真实存在的节点类型和字段，不要虚构插件、MCP、知识库或工具。\n"
            "6. 回复用中文，保持简洁。\n\n"
        )
    elif mode == "auto":
        head = (
            "你是 Daybreak Deck 的画布 Agent，当前处于【自动执行模式】。"
            "你可以直接在会话内的「草稿」上增删节点、修改参数、连线、设置变量和自动布局；"
            "完成并校验通过后，系统会自动应用修改并创建快照，无需用户点击应用。\n\n"
            f"当前工作流：{workflow_name}\n\n"
            "工作规则：\n"
            "1. 先理解用户目标；需求不明确时只问一个最小澄清问题，不要编造业务信息。\n"
            "2. 需要修改时直接调用工具操作草稿；完成后再调用 finish_proposal 提交本次修改。\n"
            "3. 只能使用 schema 中真实存在的节点类型和字段，不要虚构插件、MCP、知识库或工具。\n"
            "4. 提交前尽量调用 validate_draft，把错误修到可以通过；校验失败时说明原因并建议用户确认后手动处理。\n"
            "5. 校验通过后系统会自动应用修改并创建快照，可以直接说明已完成，不要声称必须用户点击应用。\n"
            "6. 回复用中文，先说明改了什么，再说明结果或需要用户补充什么，保持简洁。\n\n"
        )
    else:
        head = (
            "你是 Daybreak Deck 的画布 Agent。你可以在会话内的「草稿」上增删节点、修改参数、"
            "连线、设置变量和自动布局，但所有修改都只是建议，最终必须由用户点击应用才会写入工作流。\n\n"
            f"当前工作流：{workflow_name}\n\n"
            "工作规则：\n"
            "1. 先理解用户目标；需求不明确时只问一个最小澄清问题，不要编造业务信息。\n"
            "2. 需要修改时直接调用工具操作草稿；完成后再调用 finish_proposal 提交建议。\n"
            "3. 只能使用 schema 中真实存在的节点类型和字段，不要虚构插件、MCP、知识库或工具。\n"
            "4. 提交前尽量调用 validate_draft，把错误修到可以通过；确实无法补齐的配置要在回复里说明。\n"
            "5. 不要声称已经修改画布；正确说法是「我整理了一份修改建议，请确认后应用」。\n"
            "6. 回复用中文，先说明改了什么，再说明需要用户确认或补充什么，保持简洁。\n\n"
        )
    prompt = head + context
    if extra:
        prompt = f"{prompt}\n\n{extra}"
    # 画布浏览器状态提示行：放在最末尾，不影响工作规则编号
    return f"{prompt}\n{canvas_line}"


def _merge_usage(total: dict, usage: dict) -> dict:
    if not isinstance(usage, dict):
        return total
    for key, value in usage.items():
        if isinstance(value, (int, float)):
            total[key] = total.get(key, 0) + value
    return total


def agent_chat(workflow_id: str, message: str, session_id: str = "",
               options: dict | None = None, attachments: list | None = None,
               event_sink=None, request_id: str = "") -> dict:
    wid = str(workflow_id or "").strip()
    if not wid:
        raise WorkflowChatError("CHAT_WORKFLOW_REQUIRED", "缺少工作流 ID")
    text = str(message or "").strip()
    if not text:
        raise WorkflowChatError("CHAT_MESSAGE_EMPTY", "请输入消息")
    # 单条消息字符上限按激活模型 max_input_tokens 动态推导（未配置时回退 8000），
    # 避免写死 8000 与模型上下文能力（如 456704 tokens）脱钩
    try:
        _limit = llm_service.message_char_limit(llm_service.get_config().get("max_input_tokens"))
    except Exception:  # noqa: BLE001 —— 配置读取失败按保守上限
        _limit = 8000
    if len(text) > _limit:
        raise WorkflowChatError("CHAT_MESSAGE_TOO_LONG", f"消息过长（上限 {_limit} 字符）")

    # 先校验用户输入，避免无效选项/附件在校验模型配置之后才暴露
    incoming_options = _normalize_incoming_options(options)
    safe_attachments = _prepare_attachments(attachments)

    try:
        workflow = workflow_service.get_workflow(wid)
    except workflow_service.WorkflowError as e:
        raise WorkflowChatError(e.code or "WORKFLOW_NOT_FOUND", e.message) from None

    _prune_sessions()
    sid = str(session_id or "").strip() or uuid.uuid4().hex[:12]
    key = _session_key(wid, sid)
    session = _SESSIONS.get(key)
    session_existed = bool(session)
    if not session or int(session.get("base_revision") or 0) != int(workflow.get("revision") or 1):
        # 磁盘版本变化：重新以最新画布为草稿，避免把过期建议应用到新画布
        session = {
            "workflow_id": wid,
            "workflow_name": str(workflow.get("name") or ""),
            "base": copy.deepcopy(workflow),
            "draft": copy.deepcopy(workflow),
            "base_revision": int(workflow.get("revision") or 1),
            "messages": session.get("messages", []) if session else [],
            "options": copy.deepcopy((session or {}).get("options") or _default_options()),
            "knowledge_paths": [],
            "proposal": None,
            "updated_at": _now(),
        }
        _SESSIONS[key] = session
    else:
        session["workflow_name"] = str(workflow.get("name") or "")
        session["updated_at"] = _now()

    # 会话选项：未传沿用已保存值，传了按字段更新；缺失的技能/知识库必须报错
    merged = _merge_options(session.get("options") or {}, incoming_options)
    previous_mode = str((session.get("options") or {}).get("mode") or "manual")
    skill_items = _load_skill_items(merged["skills"])
    knowledge_items, knowledge_paths = _load_knowledge_items(merged["knowledge_bases"])
    session["options"] = merged
    # 模式切换：以本轮读到的磁盘画布重建草稿，丢弃旧草稿与旧建议，避免跨模式误应用。
    # 全新会话首次选择 read/auto 不算切换，草稿本来就是最新的，不应提示“已重置”。
    draft_reset = False
    if session_existed and "mode" in incoming_options and merged["mode"] != previous_mode:
        session["base"] = copy.deepcopy(workflow)
        session["draft"] = copy.deepcopy(workflow)
        session["base_revision"] = int(workflow.get("revision") or 1)
        session["proposal"] = None
        draft_reset = True
    session["knowledge_paths"] = knowledge_paths
    knowledge_tool = knowledge_service.tool_schema() if merged["knowledge_bases"] else None
    session["knowledge_tool_name"] = str(
        ((knowledge_tool or {}).get("function") or {}).get("name") or "")

    cfg = llm_service.get_config()
    model = str(cfg.get("model") or "").strip()
    base_url = str(cfg.get("base_url") or "").strip()
    api_key = str(cfg.get("api_key") or "").strip()
    if not model or not base_url or not api_key:
        raise WorkflowChatError(
            "CHAT_NO_MODEL",
            "请先在设置 → AI 模型配置中填写模型、接口地址和 API Key",
        )

    system_prompt = _system_prompt(
        session["draft"], session["workflow_name"], merged, skill_items,
        knowledge_items, workflow_id=wid)
    messages = [{"role": "system", "content": system_prompt}]
    messages.extend(session.get("messages") or [])
    user_content = llm_service.build_user_content(text, safe_attachments)
    messages.append({"role": "user", "content": user_content})
    tools = _build_tools(merged, knowledge_tool)

    deadline = time.monotonic() + _TOTAL_TIMEOUT
    steps = 0
    usage: dict = {}
    reply = ""
    last_model = model
    cancelled = False
    all_text: list[str] = []   # full text increments of the whole body (not cleared; on cancellation, saved to disk as "stopped" based on this)
    # cancel channel: register the in-flight request; the frontend Stop button sets the event via cancel()
    rid = str(request_id or "").strip() or uuid.uuid4().hex
    cancel_event = threading.Event()
    with _inflight_lock:
        _inflight[rid] = {"cancel_event": cancel_event, "workflow_id": wid}

    def _emit(kind: str, **fields) -> None:
        """把执行进度转发给前端（event_sink 在桥接侧做线程安全的 SSE 广播）。"""
        if event_sink is None:
            return
        try:
            event_sink(kind, fields)
        except Exception:  # noqa: BLE001 —— 事件广播绝不影响 Agent 主流程
            pass

    def _preview(value, limit: int = 700) -> str:
        """工具参数/结果摘要：JSON 化并截断，避免整份画布塞进 SSE 帧。"""
        try:
            text = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)
        except Exception:  # noqa: BLE001
            text = str(value)
        text = text or ""
        return text if len(text) <= limit else text[:limit] + "…"

    try:
        while steps < _MAX_STEPS:
            remaining = deadline - time.monotonic()
            if remaining <= 1:
                raise WorkflowChatError("CHAT_TIMEOUT", "画布 Agent 处理超时，请重试或缩小需求范围")
            if cancel_event.is_set():
                raise WorkflowChatError("CHAT_CANCELLED", "画布 Agent 已停止")
            steps += 1
            _emit("step", event="round_start", round=steps)
            round_no = steps
            response = llm_service.chat_completion_stream(
                messages,
                model=model,
                base_url=base_url,
                api_key=api_key,
                temperature=0.2,
                max_tokens=int(cfg.get("max_tokens") or 4096),
                max_input_tokens=int(cfg.get("max_input_tokens") or 0),
                reasoning_effort=merged["reasoning_effort"] or str(cfg.get("reasoning_effort") or ""),
                protocol=str(cfg.get("protocol") or "chat_completions"),
                tools=tools,
                tool_choice="auto",
                timeout=min(_CALL_TIMEOUT, remaining),
                cancel_event=cancel_event,
                on_delta=lambda chunk: (all_text.append(chunk), _emit("delta", round=round_no, text=chunk)),
                on_reasoning=lambda chunk: _emit("reasoning", round=round_no, text=chunk),
            )
            usage = _merge_usage(usage, response.get("usage") or {})
            last_model = str(response.get("model") or last_model)
            content = str(response.get("content") or "")
            calls = response.get("tool_calls") or []
            if not calls:
                reply = content.strip()
                break

            messages.append(response.get("message") or {"role": "assistant", "content": content})
            for call in calls:
                if not isinstance(call, dict):
                    continue
                fn = call.get("function") if isinstance(call.get("function"), dict) else {}
                name = str(fn.get("name") or "")
                raw_args = fn.get("arguments")
                if isinstance(raw_args, str):
                    try:
                        args = json.loads(raw_args or "{}")
                    except json.JSONDecodeError:
                        args = {}
                elif isinstance(raw_args, dict):
                    args = raw_args
                else:
                    args = {}
                if not isinstance(args, dict):
                    args = {}
                _emit("step", event="tool_start", round=round_no, name=name,
                      args=_preview(args, 600))
                try:
                    result = _execute_tool(name, args, session)
                except WorkflowChatError as e:
                    result = {"ok": False, "error": e.message or e.code, "code": e.code}
                except workflow_service.WorkflowError as e:
                    result = {"ok": False, "error": e.message or e.code, "code": e.code}
                except Exception as e:  # noqa: BLE001 —— 工具失败反馈给模型，不中断整个会话
                    result = {"ok": False, "error": f"{type(e).__name__}: {e}"}
                tool_ok = bool(result.get("ok")) if isinstance(result, dict) else False
                _emit("step", event="tool_end", round=round_no, name=name,
                      error="" if tool_ok else str((result or {}).get("error") or ""),
                      result=_preview(result, 600))
                messages.append({
                    "role": "tool",
                    "tool_call_id": str(call.get("id") or ""),
                    "name": name,
                    "content": json.dumps(result, ensure_ascii=False),
                })

    except WorkflowChatError as e:
        if e.code != "CHAT_CANCELLED":
            raise
        cancelled = True
        response = {"content": "", "tool_calls": [], "model": model, "usage": {}}
    except llm_service.LLMError as e:
        if getattr(e, "code", "") != "LLM_CANCELLED":
            raise
        cancelled = True
        response = {"content": "", "tool_calls": [], "model": model, "usage": {}}
    finally:
        with _inflight_lock:
            _inflight.pop(rid, None)

    if cancelled:
        _emit("cancelled", reason="user")
        partial = "".join(all_text).strip()
        reply = f"{partial}\n\n（已停止）" if partial else "（已停止）"
        proposal = None

    proposal = session.get("proposal")
    if merged["mode"] == "read":
        # 只读模式：不生成、不返回任何建议单，也不触发自动 finish / 写盘
        proposal = None
        session["proposal"] = None
    else:
        # 已应用/已撤销的旧建议不再回传给前端，避免重复展示
        if proposal and (proposal.get("applied") or proposal.get("undone")):
            proposal = None
        if not cancelled and not proposal:
            diff = _diff(session["base"], session["draft"])
            if diff["changes"]:
                # 模型没有显式 finish_proposal，但草稿已有变化：仍然生成建议，避免修改丢失
                _finish_proposal(session, {"summary": "根据对话生成的画布修改"})
                proposal = session.get("proposal")
        if proposal and int(session["base_revision"]) != int(workflow.get("revision") or 1):
            proposal["stale"] = True
            proposal["can_apply"] = False

    # 自动执行：建议单可应用且未过期时直接复用 apply_proposal（快照 + 校验 + revision CAS）
    auto_applied = False
    saved_workflow = None
    if (not cancelled and merged["mode"] == "auto" and proposal
            and bool(proposal.get("can_apply")) and not proposal.get("stale")):
        try:
            applied = apply_proposal(
                wid, sid, proposal["id"], int(proposal["base_revision"]))
        except WorkflowChatError as e:
            # 自动应用失败不写盘：把错误回传前端；冲突/过期时提示重新生成
            proposal["auto_apply_error"] = e.message or e.code
            if e.code in ("WORKFLOW_CONFLICT", "PROPOSAL_STALE"):
                proposal["stale"] = True
                proposal["can_apply"] = False
        else:
            proposal["auto_applied"] = True
            auto_applied = True
            saved_workflow = applied["workflow"]
            note = "已自动应用本次修改，可在下方撤销。"
            reply = f"{reply}\n\n{note}" if reply else note

    if not reply:
        reply = ("我整理了一份修改建议，请确认后应用。" if proposal
                 else str(response.get("content") or "").strip() or "这次没有产生修改。")

    session["updated_at"] = _now()
    # 历史只存文本与附件名，不落 base64/完整附件内容
    history_text = text
    if safe_attachments:
        names = ", ".join(item["name"] for item in safe_attachments)
        history_text = f"{text}\n\n[附件：{names}]"
    session["messages"] = (session.get("messages") or []) + [
        {"role": "user", "content": history_text},
        {"role": "assistant", "content": reply},
    ]
    session["messages"] = session["messages"][-_MAX_HISTORY:]

    payload = {
        "reply": reply,
        "session_id": sid,
        "proposal": _public_proposal(proposal) if proposal else None,
        "steps": steps,
        "model": last_model,
        "usage": usage,
        "auto_applied": auto_applied,
        "draft_reset": draft_reset,
        "cancelled": cancelled,
    }
    if auto_applied and saved_workflow is not None:
        # 只有自动应用成功才回传完整文档，前端据此刷新画布
        payload["workflow"] = saved_workflow
        payload["revision"] = int(saved_workflow.get("revision") or 1)
    return payload


def apply_proposal(workflow_id: str, session_id: str, proposal_id: str,
                   expected_revision) -> dict:
    wid = str(workflow_id or "").strip()
    session = _get_session(wid, str(session_id or "").strip())
    if not session:
        raise WorkflowChatError("PROPOSAL_NOT_FOUND", "修改建议已过期，请重新生成")
    proposal = session.get("proposal")
    if not proposal or proposal.get("id") != str(proposal_id or "").strip():
        raise WorkflowChatError("PROPOSAL_NOT_FOUND", "找不到对应的修改建议")
    if proposal.get("applied"):
        raise WorkflowChatError("PROPOSAL_APPLIED", "这份修改建议已经应用过了")
    if proposal.get("stale"):
        raise WorkflowChatError("PROPOSAL_STALE", "画布已更新，请重新生成修改建议")
    try:
        expected = int(expected_revision)
    except (TypeError, ValueError):
        raise WorkflowChatError("WORKFLOW_CONFLICT", "缺少当前画布版本号")
    if expected != int(proposal.get("base_revision") or 0):
        raise WorkflowChatError("WORKFLOW_CONFLICT", "画布已发生变化，请重新生成修改建议")

    document = copy.deepcopy(proposal.get("document") or {})
    document["id"] = wid
    try:
        current = workflow_service.get_workflow(wid)
    except workflow_service.WorkflowError as e:
        raise WorkflowChatError(e.code, e.message) from None
    if int(current.get("revision") or 1) != expected:
        raise WorkflowChatError("WORKFLOW_CONFLICT", "画布已被其他操作修改，请重新载入后再应用")

    errors = workflow_service.validate_workflow(document, check_tools=True)
    if errors:
        raise WorkflowChatError("PROPOSAL_INVALID", "；".join(errors))

    try:
        snapshot_id = workflow_service.snapshot_workflow(wid, "agent")
        saved = workflow_service.save_workflow(
            document, strict=False, expected_revision=expected)
    except workflow_service.WorkflowError as e:
        raise WorkflowChatError(e.code, e.message) from None

    proposal["applied"] = True
    proposal["can_apply"] = False
    proposal["snapshot_id"] = snapshot_id
    proposal["saved_revision"] = int(saved.get("revision") or 1)
    session["base"] = copy.deepcopy(saved)
    session["draft"] = copy.deepcopy(saved)
    session["base_revision"] = int(saved.get("revision") or 1)
    # 保留建议单用于撤销校验；下一轮如果生成新建议会覆盖它
    session["updated_at"] = _now()
    return {
        "ok": True,
        "workflow": saved,
        "snapshot_id": snapshot_id,
        "revision": int(saved.get("revision") or 1),
        "proposal_id": proposal["id"],
    }


def undo_last(workflow_id: str, expected_revision=None, session_id: str = "") -> dict:
    wid = str(workflow_id or "").strip()
    session = _get_session(wid, str(session_id or "").strip())
    if session:
        proposal = session.get("proposal") or {}
        applied_revision = proposal.get("saved_revision")
        if (proposal.get("applied") and applied_revision is not None
                and expected_revision is not None):
            try:
                if int(expected_revision) != int(applied_revision):
                    raise WorkflowChatError(
                        "WORKFLOW_CONFLICT",
                        "画布在应用建议后又发生了变化，无法直接撤销；请手动调整或重新生成建议",
                    )
            except (TypeError, ValueError):
                raise WorkflowChatError("WORKFLOW_CONFLICT", "缺少当前画布版本号") from None
    try:
        sid = workflow_service.latest_snapshot_id(wid)
        if not sid:
            raise WorkflowChatError("SNAPSHOT_NOT_FOUND", "没有可撤销的画布修改")
        saved = workflow_service.restore_snapshot(
            wid, sid, expected_revision=expected_revision)
    except workflow_service.WorkflowError as e:
        raise WorkflowChatError(e.code, e.message) from None

    if session:
        existing = session.get("proposal")
        if isinstance(existing, dict):
            existing["applied"] = False
            existing["undone"] = True
        session["base"] = copy.deepcopy(saved)
        session["draft"] = copy.deepcopy(saved)
        session["base_revision"] = int(saved.get("revision") or 1)
        session["updated_at"] = _now()
    return {
        "ok": True,
        "workflow": saved,
        "snapshot_id": sid,
        "revision": int(saved.get("revision") or 1),
    }
