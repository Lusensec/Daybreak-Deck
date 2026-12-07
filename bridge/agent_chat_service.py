"""全局 Agent 持久会话：data/agents/sessions/<agent_id>/<session>.json。

与画布 Agent 的内存草稿会话不同，全局 Agent 的对话需要跨页面、跨重启保留：
  - 每个 Agent 默认一个主会话 main.json；「新对话」即重置 main.json；
  - 从工作流 Agent 节点右键进入调试时使用独立会话 debug-<workflow>-<node>.json，
    避免调试内容污染主会话；
  - 历史只保存 user / assistant 文本与附件名，不落 base64 或工具原始输出；
  - 每轮把历史交给 agent_service.run_agent(history=...)，模型即可续接上下文。

工具默认自动执行；options.readonly=True 时过滤命令、写文件与浏览器写操作，
只保留读取/查询类工具，用于「只看不动」的场景。

错误码：
  AGENT_CHAT_MESSAGE_EMPTY / AGENT_CHAT_MESSAGE_TOO_LONG / AGENT_CHAT_OPTION_INVALID /
  AGENT_CHAT_ATTACHMENT_INVALID / AGENT_CHAT_SESSION_INVALID
"""
from __future__ import annotations

import json
import os
import re
import tempfile
from datetime import datetime, timezone
from pathlib import Path

from . import (agent_profile_service, agent_service, llm_service,
               upload_service, workflow_service)

_MAX_MESSAGE = 8000
_MAX_HISTORY = 40
_MAX_SESSION_ID = 96
_MAX_ATTACHMENTS = 4
_DEFAULT_TIMEOUT = 300.0
_SESSION_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,96}$")
_MAIN_SESSION = "main"
_DEBUG_PREFIX = "debug-"
_TITLE_LIMIT = 40
_DEFAULT_TITLE = "新对话"
_ATTACHMENT_MARK = "\n\n[附件："

# 只读模式过滤的写操作工具（其余读取类工具保留）
_READONLY_BLOCKED_TOOLS = frozenset({
    "builtin:run_command", "builtin:write_file",
    "browser:browser_click", "browser:browser_input", "browser:browser_js",
})

_ATTACHMENT_IMAGE_EXTS = frozenset({".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"})
_ATTACHMENT_TEXT_EXTS = frozenset({".txt", ".md", ".json", ".csv", ".yaml", ".yml", ".log"})
_ATTACHMENT_DOC_EXTS = frozenset({
    ".pdf", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx",
})
_ATTACHMENT_EXTS = _ATTACHMENT_IMAGE_EXTS | _ATTACHMENT_TEXT_EXTS | _ATTACHMENT_DOC_EXTS


class AgentChatError(Exception):
    def __init__(self, code: str, message: str = ""):
        self.code = code
        self.message = message
        super().__init__(f"{code}: {message}")


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="microseconds")


# ---------------------------------------------------------------- 会话存储
def _check_session_id(session_id) -> str:
    text = str(session_id or "").strip() or _MAIN_SESSION
    if not _SESSION_ID_RE.match(text):
        raise AgentChatError(
            "AGENT_CHAT_SESSION_INVALID",
            "会话 ID 非法（仅字母/数字/下划线/短横线，1-96 位）",
        )
    return text


def session_path(agent_id: str, session_id: str = "") -> Path:
    aid = agent_profile_service._check_id(agent_id)
    sid = _check_session_id(session_id)
    return agent_profile_service.sessions_dir(aid) / f"{sid}.json"


def _load_session(agent_id: str, session_id: str) -> dict:
    path = session_path(agent_id, session_id)
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {"session_id": session_id, "messages": [], "updated_at": ""}
    except (OSError, json.JSONDecodeError):
        # 损坏的会话从空开始，不阻断对话
        return {"session_id": session_id, "messages": [], "updated_at": ""}
    if not isinstance(data, dict):
        return {"session_id": session_id, "messages": [], "updated_at": ""}
    messages = data.get("messages")
    return {
        "session_id": session_id,
        "messages": [m for m in messages if isinstance(m, dict)]
        if isinstance(messages, list) else [],
        "updated_at": str(data.get("updated_at") or ""),
    }


def _save_session(agent_id: str, session: dict) -> None:
    path = session_path(agent_id, session.get("session_id") or _MAIN_SESSION)
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "version": 1,
        "session_id": session.get("session_id") or _MAIN_SESSION,
        "messages": session.get("messages") or [],
        "updated_at": session.get("updated_at") or _now(),
    }
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), prefix=".session_")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(payload, f, ensure_ascii=False, indent=2)
        os.replace(tmp, path)
    except Exception:
        if os.path.exists(tmp):
            try:
                os.remove(tmp)
            except OSError:
                pass
        raise


def get_session(agent_id: str, session_id: str = "") -> dict:
    """读取会话消息（不存在时返回空消息列表）。"""
    aid = agent_profile_service._check_id(agent_id)
    # 先校验 Agent 存在，避免给已删除的 Agent 建会话
    agent_profile_service.get_agent(aid)
    sid = _check_session_id(session_id)
    session = _load_session(aid, sid)
    return {
        "session_id": sid,
        "messages": session["messages"],
        "updated_at": session["updated_at"],
    }


def _session_title(messages: list) -> str:
    """取首条 user 消息作为标题，剥离附件说明后截断。"""
    for message in messages:
        if not isinstance(message, dict) or message.get("role") != "user":
            continue
        text = str(message.get("content") or "").split(_ATTACHMENT_MARK, 1)[0].strip()
        return text[:_TITLE_LIMIT] if text else _DEFAULT_TITLE
    return _DEFAULT_TITLE


def list_sessions(agent_id: str) -> list:
    """列出某个 Agent 的持久会话摘要（按 updated_at 倒序，损坏文件跳过）。"""
    aid = agent_profile_service._check_id(agent_id)
    agent_profile_service.get_agent(aid)
    folder = agent_profile_service.sessions_dir(aid)
    if not folder.is_dir():
        return []
    out: list = []
    for path in folder.glob("*.json"):
        sid = path.stem
        if not _SESSION_ID_RE.match(sid):
            continue
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        if not isinstance(data, dict):
            continue
        messages = data.get("messages")
        messages = messages if isinstance(messages, list) else []
        out.append({
            "session_id": sid,
            "kind": "debug" if sid.startswith(_DEBUG_PREFIX) else "main",
            "title": _session_title(messages),
            "message_count": len(messages),
            "updated_at": str(data.get("updated_at") or ""),
        })
    out.sort(key=lambda item: item["updated_at"], reverse=True)
    return out


def reset_session(agent_id: str, session_id: str = "") -> dict:
    """删除会话文件（主会话即「新对话」，调试会话同理）。"""
    aid = agent_profile_service._check_id(agent_id)
    sid = _check_session_id(session_id)
    path = session_path(aid, sid)
    if path.is_file():
        path.unlink()
    return {"ok": True, "session_id": sid}


# ---------------------------------------------------------------- 选项与附件
def _normalize_options(raw) -> dict:
    if raw is None:
        return {"readonly": False, "reasoning_effort": ""}
    if not isinstance(raw, dict):
        raise AgentChatError("AGENT_CHAT_OPTION_INVALID", "options 必须是对象")
    readonly = bool(raw.get("readonly")) if "readonly" in raw else False
    effort = str(raw.get("reasoning_effort") or "").strip().lower()
    if effort and effort not in llm_service._REASONING_EFFORTS:
        raise AgentChatError(
            "AGENT_CHAT_OPTION_INVALID",
            "reasoning_effort 必须是 " + " / ".join(llm_service._REASONING_EFFORTS) + " 之一",
        )
    return {"readonly": readonly, "reasoning_effort": effort}


def _attachment_type(path: Path) -> str:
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
        raise AgentChatError("AGENT_CHAT_ATTACHMENT_INVALID", "attachments 必须是数组")
    if not raw:
        return []
    if len(raw) > _MAX_ATTACHMENTS:
        raise AgentChatError(
            "AGENT_CHAT_ATTACHMENT_INVALID", f"附件最多 {_MAX_ATTACHMENTS} 个")
    safe: list = []
    for item in raw:
        if not isinstance(item, dict):
            raise AgentChatError("AGENT_CHAT_ATTACHMENT_INVALID", "附件格式无效")
        value = str(item.get("value") or "").strip()
        if not value:
            raise AgentChatError("AGENT_CHAT_ATTACHMENT_INVALID", "附件缺少文件路径")
        try:
            path = upload_service.resolve_upload_path(value)
        except upload_service.UploadError as e:
            raise AgentChatError(
                "AGENT_CHAT_ATTACHMENT_INVALID", e.message or "附件路径无效") from None
        if path.suffix.lower() not in _ATTACHMENT_EXTS:
            raise AgentChatError(
                "AGENT_CHAT_ATTACHMENT_INVALID", f"不支持的附件类型：{path.name}")
        safe.append({
            "name": str(item.get("name") or "").strip() or path.name,
            "type": str(item.get("type") or "").strip() or _attachment_type(path),
            "value": str(path),
        })
    return safe


def _filter_tools(tools: list, readonly: bool) -> list:
    if not readonly:
        return list(tools)
    return [token for token in tools if token not in _READONLY_BLOCKED_TOOLS]


# ---------------------------------------------------------------- 调试上下文
def _debug_session_id(context: dict) -> str:
    wid = str(context.get("workflow_id") or "").strip()
    nid = str(context.get("node_id") or "").strip()
    if not wid or not nid:
        return _MAIN_SESSION
    sid = f"debug-{wid}-{nid}"
    return sid[:_MAX_SESSION_ID]


def _context_text(context) -> str:
    """把节点调试上下文转成系统提示词附加块；工作流/节点不存在时退化为 ID。"""
    if not isinstance(context, dict):
        return ""
    wid = str(context.get("workflow_id") or "").strip()
    nid = str(context.get("node_id") or "").strip()
    if not wid and not nid:
        return ""
    lines = ["【当前调试上下文】"]
    node_prompt = ""
    flow_name = ""
    if wid:
        try:
            workflow = workflow_service.get_workflow(wid)
            flow_name = str(workflow.get("name") or "")
            for node in workflow.get("nodes") or []:
                if isinstance(node, dict) and str(node.get("id")) == nid:
                    data = node.get("data") if isinstance(node.get("data"), dict) else {}
                    node_prompt = str(data.get("prompt") or "")
                    break
        except workflow_service.WorkflowError:
            flow_name = ""
    if flow_name or wid:
        lines.append(f"- 工作流：{flow_name or '未知'}（{wid}）")
    if nid:
        lines.append(f"- Agent 节点：{nid}")
    if node_prompt:
        lines.append(f"- 节点任务提示词：{node_prompt}")
    lines.append(
        "你正在调试该工作流中的 Agent 节点。回答时结合节点任务提示词与当前 Agent 定义，"
        "如需模拟节点执行，直接按要求完成，不要修改工作流。")
    return "\n".join(lines)


# ---------------------------------------------------------------- 对话
def chat(agent_id: str, message: str, session_id: str = "",
         options: dict | None = None, attachments: list | None = None,
         context: dict | None = None) -> dict:
    """执行一轮全局 Agent 对话，并把 user/assistant 文本追加到持久会话。"""
    aid = agent_profile_service._check_id(agent_id)
    text = str(message or "").strip()
    if not text:
        raise AgentChatError("AGENT_CHAT_MESSAGE_EMPTY", "请输入消息")
    if len(text) > _MAX_MESSAGE:
        raise AgentChatError(
            "AGENT_CHAT_MESSAGE_TOO_LONG", f"消息过长（上限 {_MAX_MESSAGE} 字符）")

    opts = _normalize_options(options)
    safe_attachments = _prepare_attachments(attachments)
    # 先解析定义：不存在时立即报错，避免创建孤立会话
    profile = agent_profile_service.resolve(aid)

    sid = str(session_id or "").strip()
    if not sid and isinstance(context, dict):
        sid = _debug_session_id(context)
    sid = _check_session_id(sid)

    session = _load_session(aid, sid)
    history = [
        {"role": str(m.get("role")), "content": str(m.get("content") or "")}
        for m in session["messages"]
        if m.get("role") in ("user", "assistant") and str(m.get("content") or "").strip()
    ][-_MAX_HISTORY:]

    context_text = _context_text(context)
    system_prompt = str(profile.get("system_prompt") or "").strip()
    if context_text:
        system_prompt = f"{system_prompt}\n\n{context_text}".strip() if system_prompt else context_text

    workspace = str(profile.get("workspace") or "").strip()
    if not workspace:
        workspace = str(workflow_service.project_root()
                        / "data" / "workspaces" / "agents" / aid)
    data = {
        "prompt": text,
        "system_prompt": system_prompt,
        "model": str(profile.get("model") or ""),
        "base_url": str(profile.get("base_url") or ""),
        "api_key": str(profile.get("api_key") or ""),
        "temperature": profile.get("temperature"),
        "max_tokens": profile.get("max_tokens"),
        "max_input_tokens": profile.get("max_input_tokens"),
        "reasoning_effort": opts["reasoning_effort"] or str(profile.get("reasoning_effort") or ""),
        "max_steps": profile.get("max_steps"),
        "tools": _filter_tools(list(profile.get("tools") or []), opts["readonly"]),
        "tool_params": profile.get("tool_params") or {},
        "knowledge": profile.get("knowledge") or [],
        "knowledge_bases": profile.get("knowledge_bases") or [],
        "skills": profile.get("skills") or [],
        "workspace": workspace,
    }
    timeout = float(profile.get("timeout") or _DEFAULT_TIMEOUT)
    try:
        result = agent_service.run_agent(
            data,
            timeout=timeout,
            workflow_id="",
            node_id="",
            history=history,
            attachments=safe_attachments,
        )
    except agent_service.AgentError as e:
        raise AgentChatError(e.code or "AGENT_CHAT_FAILED", e.message or str(e)) from None

    reply = str(result.get("content") or "").strip()
    if not reply:
        reply = "（模型没有返回内容，请重试）"

    user_text = text
    if safe_attachments:
        names = ", ".join(item["name"] for item in safe_attachments)
        user_text = f"{text}\n\n[附件：{names}]"
    messages = list(session["messages"]) + [
        {"role": "user", "content": user_text},
        {"role": "assistant", "content": reply},
    ]
    session["session_id"] = sid
    session["messages"] = messages[-_MAX_HISTORY:]
    session["updated_at"] = _now()
    _save_session(aid, session)

    return {
        "reply": reply,
        "session_id": sid,
        "readonly": opts["readonly"],
        "model": str(result.get("model") or ""),
        "steps": result.get("steps") or [],
        "usage": result.get("usage") or {},
        "truncated": bool(result.get("truncated")),
        "warnings": result.get("warnings") or [],
    }
