"""全局 Agent 持久会话：data/agents/sessions/<agent_id>/<session>.json。

与画布 Agent 的内存草稿会话不同，全局 Agent 的对话需要跨页面、跨重启保留：
  - 每个 Agent 默认一个主会话 main.json；「新对话」即重置 main.json；
  - 从工作流 Agent 节点右键进入调试时使用独立会话 debug-<workflow>-<node>.json，
    避免调试内容污染主会话；
  - 历史只保存 user / assistant 文本与附件名，不落 base64 或工具原始输出；
  - 每轮把历史交给 agent_service.run_agent(history=...)，模型即可续接上下文。

工具默认手动审批：执行命令、写文件与浏览器写操作需用户逐次确认；
options.mode="auto" 时全部直接执行。安全的读取/查询类工具始终直接运行。
options.readonly=True 仍保留给旧客户端：直接过滤所有写操作。

错误码：
  AGENT_CHAT_MESSAGE_EMPTY / AGENT_CHAT_MESSAGE_TOO_LONG / AGENT_CHAT_OPTION_INVALID /
  AGENT_CHAT_ATTACHMENT_INVALID / AGENT_CHAT_SESSION_INVALID /
  AGENT_CHAT_TITLE_EMPTY / AGENT_CHAT_TITLE_TOO_LONG / AGENT_CHAT_TITLE_NO_MESSAGES /
  AGENT_CHAT_TITLE_FAILED / AGENT_CHAT_SESSION_BUSY / AGENT_CHAT_QUEUE_NOT_FOUND
"""
from __future__ import annotations

import json
import os
import re
import tempfile
import threading
import time
import uuid
from collections import deque
from copy import deepcopy
from datetime import datetime, timezone
from pathlib import Path

from . import (agent_profile_service, agent_service, browser_profile_service,
               history_service, llm_service,
               memory_service, upload_service, workflow_agent_service,
               workflow_chat_service, workflow_service)

_MAX_HISTORY = 40
_MAX_SESSION_ID = 96
_MAX_ATTACHMENTS = 4
_MAX_CONTEXT_FILES = 10
_CONTEXT_FILE_BYTES = 32768
_CONTEXT_DIR_ENTRIES = 50
_CONTEXT_TOTAL_CHARS = 60000
_STREAM_FLUSH_SECONDS = 0.05
_DEFAULT_TIMEOUT = 60.0
_SESSION_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,96}$")
_MAIN_SESSION = "main"
_DEBUG_PREFIX = "debug-"
_TITLE_LIMIT = 40
_DEFAULT_TITLE = "新对话"
# 会话命名（AI / 手动）的标题长度上限
_TITLE_MAX = 48
_ATTACHMENT_MARK = "\n\n[附件："

# 只读模式过滤的写操作工具（其余读取类工具保留）
_READONLY_BLOCKED_TOOLS = frozenset({
    "builtin:run_command", "builtin:write_file", "builtin:save_memory",
    "browser:browser_click", "browser:browser_input", "browser:browser_js",
    # 桌面操作：截图保留（只读），5 个写动作过滤
    "computer:computer_click", "computer:computer_move", "computer:computer_type",
    "computer:computer_key", "computer:computer_scroll",
})

# 工作记录落盘（work.detail）字段上限：思考全文 / 正文 / 工具参数 / 整个 work_meta
_DETAIL_THINKING_CHARS = 4000
_DETAIL_TEXT_CHARS = 2000
_DETAIL_ARGS_CHARS = 500
_WORK_META_MAX_CHARS = 20480

# 增量落盘节流：轮执行期间 assistant 半成品（incomplete 占位）的最短写盘间隔。
# 进程中途被杀/崩溃时最多丢「最后一个间隔内」的增量，而非整轮（含 user 消息）
_PARTIAL_PERSIST_SECONDS = 2.0

# 断点检查点（message 级状态）落盘上限：字符 / 条数；超限从头部裁剪并截断工具结果。
# 检查点只服务续跑，不追求完整重放，因此工具结果截断到 2000 字足够模型接续上下文。
_CHECKPOINT_MAX_CHARS = 120_000
_CHECKPOINT_MAX_MESSAGES = 32
# 「继续」兜底提示词：会话没有检查点（旧会话 / 早期报错轮）时退化为普通续写轮
_RESUME_FALLBACK_PROMPT = (
    "上一轮因错误中断。请从最后一个未完成的步骤继续执行，不要重复已完成的工具操作；"
    "如任务已全部完成，请总结结果。")

# 手动审批模式下需逐次确认的危险工具（registry 中的全名）
_APPROVAL_REQUIRED_TOOLS = _READONLY_BLOCKED_TOOLS

# 全局 Agent 的浏览器会话键：并入全局浏览器标签（useBrowserStore 的 id 规则 菜单::名），
# 让 Agent 驱动的正是工作区「浏览器」面板里可见的那个标签，实时同步 Agent 的浏览。
# 按 Agent 隔离（浏览器::Agent-<aid 前 8 位>）：各 Agent 独立页面/宿主，避免两个 Agent
# 并发浏览同一标签时互相串扰（导航竞态、读操作打错页）。前端据同一 agentId 前 8 位开同名标签
AGENT_BROWSER_TAB_PREFIX = "浏览器::Agent-"


def agent_browser_tab(agent_id: str, profile_id: str = "") -> str:
    """该 Agent 专属的浏览器标签 / native 会话键。

    profile_id 非空且非 "shared" 时追加 ·<profile_id> 后缀（中点 U+00B7），
    使不同 profile 的 Agent 标签落到不同 WebView2 user data folder（隔离 cookie）。
    未绑定 profile 时保持原键（向后兼容）。
    """
    base = f"{AGENT_BROWSER_TAB_PREFIX}{str(agent_id)[:8]}"
    p = (profile_id or "").strip()
    if p and p != "shared":
        return f"{base}·{p}"
    return base

# pending_id -> _Approval；进程内即可，RPC 与 Agent 工作线程共享
_approvals_lock = threading.Lock()
_pending_approvals: dict[str, dict] = {}
_APPROVAL_WAIT_SECONDS = 600.0


# 反问（ask_user）通道：pending_id -> {request_id, agent_id, tool_call_id, question,
#   event, resolved, answer, chosen_option, created_at}；进程内即可，RPC 与 Agent 工作线程共享
_user_inputs_lock = threading.Lock()
_pending_user_inputs: dict[str, dict] = {}
# 反问等待超时上限（秒）；测试时可 monkeypatch 此常量缩短等待
_ASK_USER_TIMEOUT = 600.0

# 任意步骤暂停（interrupt）通道：pending_id -> {request_id, agent_id, tool_call_id,
#   reason, options, event, resolved, cancelled, answer, chosen_option, created_at}。
# 与审批同构，但由模型在任意步骤主动请求，不绑定危险工具白名单；
# 用户选择后以 tool observation 回填，运行循环据此继续或调整。
_interrupts_lock = threading.Lock()
_pending_interrupts: dict[str, dict] = {}
_INTERRUPT_WAIT_SECONDS = 600.0
# 用户点「放弃/停止」时回填的保留选项值（其余选项与空值均视为继续）
_INTERRUPT_STOP = "__stop__"


# 进行中对话登记表：request_id -> {"cancel_event", "agent_id", "session_id"}；
# 前端「停止」按钮经 agent.chat.cancel 置位事件，run_agent 在轮间/工具中轮询退出
_inflight_lock = threading.Lock()
_inflight: dict[str, dict] = {}

# 会话级运行队列（v3.1.83 排队发送 / 插入发送的后端底座）：
#   _busy_sessions —— session_key(f"{aid}/{sid}") -> 正在运行的 request_id；
#   _session_queues —— session_key -> 待发任务 deque（FIFO；front=True 插队到头部，
#     配合 cancel 即「终止并插入发送」语义）。
# 同一会话任意时刻只有一个 _chat_turn 在执行（持 busy 标记的线程独占），
# 保证会话 JSON 的读-改-写、浏览器标签与记忆沉淀不会互相竞态；
# 每轮结束自动接力队列头部（_relay_queue），单项失败不阻塞后续队列项。
_queue_lock = threading.Lock()
_busy_sessions: dict[str, str] = {}
_session_queues: dict[str, deque] = {}


def list_running() -> list[dict]:
    """进行中对话快照：[{agent_id, request_id}, ...]；无在途 → []。

    供只读 RPC agent.running.list 暴露（前端重载后重建 Agent 黄点），
    按注册先后排序，读锁取快照，不影响在途轮次。"""
    with _inflight_lock:
        return [
            {"agent_id": str(item.get("agent_id") or ""),
             "request_id": rid}
            for rid, item in _inflight.items()
        ]


def cancel(request_id: str, agent_id: str = "") -> dict:
    """停止一次进行中的对话：置位取消事件；run_agent 会尽快收尾。

    请求不存在/已结束返回 AGENT_CHAT_CANCEL_NOT_FOUND（前端按「已结束」提示）。"""
    rid = str(request_id or "").strip()
    if not rid:
        raise AgentChatError("AGENT_CHAT_CANCEL_NOT_FOUND", "请求不存在或已结束")
    with _inflight_lock:
        item = _inflight.get(rid)
        if item is None:
            raise AgentChatError("AGENT_CHAT_CANCEL_NOT_FOUND", "请求不存在或已结束")
        if agent_id and item.get("agent_id") != agent_id:
            raise AgentChatError("AGENT_CHAT_CANCEL_MISMATCH", "请求与当前对话不匹配")
        item["cancel_event"].set()
    # 正在阻塞等待用户审批时同步拒绝该请求，避免 Agent 卡在审批等到超时
    with _approvals_lock:
        for pending_id, approval in list(_pending_approvals.items()):
            if (approval.get("request_id") == rid
                    and not approval.get("resolved")):
                approval["resolved"] = True
                approval["approved"] = False
                approval["event"].set()
    # 正在阻塞等待用户反问时同步取消该请求，避免 Agent 卡在反问等到超时
    with _user_inputs_lock:
        for pending_id, item in list(_pending_user_inputs.items()):
            if (item.get("request_id") == rid
                    and not item.get("resolved")):
                item["resolved"] = True
                item["cancelled"] = True
                item["event"].set()
    # 正在阻塞等待用户确认任意步骤暂停时同步取消，避免 Agent 卡在等待
    with _interrupts_lock:
        for pending_id, item in list(_pending_interrupts.items()):
            if (item.get("request_id") == rid
                    and not item.get("resolved")):
                item["resolved"] = True
                item["cancelled"] = True
                item["event"].set()
    return {"ok": True, "request_id": rid}


def resolve_approval(pending_id: str, approved: bool, request_id: str = "") -> dict:
    """用户在前端点击同意/拒绝；唤醒正在等待的 Agent 工具调用。"""
    pid = str(pending_id or "").strip()
    with _approvals_lock:
        item = _pending_approvals.get(pid)
        if item is None:
            raise AgentChatError("AGENT_APPROVAL_NOT_FOUND", "审批请求不存在或已处理")
        if request_id and item.get("request_id") != request_id:
            raise AgentChatError("AGENT_APPROVAL_MISMATCH", "审批请求与当前对话不匹配")
        if item.get("resolved"):
            raise AgentChatError("AGENT_APPROVAL_RESOLVED", "该审批请求已处理")
        item["resolved"] = True
        item["approved"] = bool(approved)
        item["event"].set()
    return {"ok": True, "pending_id": pid, "approved": bool(approved)}


def resolve_user_input(pending_id: str, answer: str,
                      chosen_option: str = "") -> dict:
    """用户在前端提交反问答案；唤醒正在等待的 ask_user 工具调用。

    pending 不存在或已解决 → AGENT_ASK_INPUT_NOT_FOUND。"""
    pid = str(pending_id or "").strip()
    with _user_inputs_lock:
        item = _pending_user_inputs.get(pid)
        if item is None or item.get("resolved"):
            raise AgentChatError(
                "AGENT_ASK_INPUT_NOT_FOUND",
                "反问请求不存在或已处理")
        item["resolved"] = True
        item["answer"] = str(answer or "")
        item["chosen_option"] = str(chosen_option or "")
        item["event"].set()
    return {"ok": True, "pending_id": pid}


def resolve_interrupt(pending_id: str, answer: str = "",
                      chosen_option: str = "", request_id: str = "") -> dict:
    """用户在前端确认任意步骤暂停（继续 / 放弃）；唤醒正在等待的 interrupt 工具调用。

    pending 不存在或已解决 → AGENT_ASK_INPUT_NOT_FOUND。"""
    pid = str(pending_id or "").strip()
    with _interrupts_lock:
        item = _pending_interrupts.get(pid)
        if item is None or item.get("resolved"):
            raise AgentChatError(
                "AGENT_ASK_INPUT_NOT_FOUND",
                "暂停请求不存在或已处理")
        if request_id and item.get("request_id") != request_id:
            raise AgentChatError("AGENT_ASK_INPUT_MISMATCH",
                                 "请求与当前对话不匹配")
        item["resolved"] = True
        item["answer"] = str(answer or "")
        item["chosen_option"] = str(chosen_option or "")
        item["event"].set()
    return {"ok": True, "pending_id": pid,
            "chosen_option": item.get("chosen_option") or ""}


_ATTACHMENT_IMAGE_EXTS = frozenset({".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"})
_ATTACHMENT_TEXT_EXTS = frozenset({".txt", ".md", ".json", ".csv", ".yaml", ".yml", ".log"})
_ATTACHMENT_DOC_EXTS = frozenset({
    ".pdf", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx",
})
_ATTACHMENT_EXTS = _ATTACHMENT_IMAGE_EXTS | _ATTACHMENT_TEXT_EXTS | _ATTACHMENT_DOC_EXTS

# @ 引用文件夹时，为「小文本文件」内联摘要的扩展名白名单
_CONTEXT_TEXT_EXTS = frozenset({
    ".txt", ".md", ".json", ".csv", ".yaml", ".yml", ".log", ".py", ".js",
    ".ts", ".tsx", ".jsx", ".html", ".css", ".ini", ".toml", ".xml",
})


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
    empty = lambda: {"session_id": session_id, "messages": [],
                     "summary": "", "title": "", "updated_at": ""}  # noqa: E731
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return empty()
    except (OSError, json.JSONDecodeError):
        # 损坏的会话从空开始，不阻断对话
        return empty()
    if not isinstance(data, dict):
        return empty()
    messages = data.get("messages")
    msgs = [m for m in messages if isinstance(m, dict)] if isinstance(messages, list) else []
    # 崩溃恢复：上一轮被进程中断（未走完轮末收尾）留下的「未流出任何正文」的
    # assistant 不完整占位直接丢弃，避免历史里出现空消息气泡；有正文的占位保留
    if (msgs and msgs[-1].get("role") == "assistant"
            and msgs[-1].get("incomplete")
            and not str(msgs[-1].get("content") or "").strip()):
        msgs.pop()
    # 断点检查点（message 级状态）：仅在本轮未正常收尾时存在，供「继续」续跑
    ck = data.get("checkpoint")
    if not (isinstance(ck, dict) and isinstance(ck.get("messages"), list)):
        ck = None
    return {
        "session_id": session_id,
        "messages": msgs,
        "summary": str(data.get("summary") or ""),
        "title": str(data.get("title") or ""),
        "updated_at": str(data.get("updated_at") or ""),
        "checkpoint": ck,
    }


def _save_session(agent_id: str, session: dict) -> None:
    path = session_path(agent_id, session.get("session_id") or _MAIN_SESSION)
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "version": 2,
        "session_id": session.get("session_id") or _MAIN_SESSION,
        "messages": session.get("messages") or [],
        "summary": session.get("summary") or "",
        "title": session.get("title") or "",
        "updated_at": session.get("updated_at") or _now(),
        # 断点检查点：正常收尾后置 None；报错/取消/崩溃残留时保留供续跑
        "checkpoint": session.get("checkpoint"),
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


def get_session(agent_id: str, session_id: str = "", limit: int | None = None, before: int = 0) -> dict:
    """读取会话消息（不存在时返回空消息列表）。

    分页（limit 给定时）：before = 客户端已取的「最近端消息条数」（首屏为 0），
    返回更早一窗 messages[total-before-limit : total-before]，配合 total 供前端
    向上翻页；不带 limit 时全量返回（旧行为，total = len(messages)）。
    """
    aid = agent_profile_service._check_id(agent_id)
    # 先校验 Agent 存在，避免给已删除的 Agent 建会话
    agent_profile_service.get_agent(aid)
    sid = _check_session_id(session_id)
    session = _load_session(aid, sid)
    msgs = session["messages"]
    total = len(msgs)
    page = msgs
    if limit:
        lim = max(1, min(int(limit), total))
        b = max(0, min(int(before or 0), total))
        if b == 0:
            # 首屏（before=0）：返回最近 lim 条
            page = msgs[max(0, total - lim):total]
        else:
            # 向上翻页（before>0）：返回更早一窗
            page = msgs[max(0, b - lim):b]
    return {
        "session_id": sid,
        "messages": page,
        "total": total,
        "summary": session.get("summary") or "",
        "title": session.get("title") or "",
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
        # 命名优先：手动/AI 命名落盘的 title，未命名时回落首条消息截断
        title = str(data.get("title") or "").strip()
        out.append({
            "session_id": sid,
            "kind": "debug" if sid.startswith(_DEBUG_PREFIX) else "main",
            "title": title or _session_title(messages),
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


def usage_stats(agent_id: str) -> dict:
    """聚合该 Agent 所有会话的 token 用量（扫描助手消息的 work.usage 落盘数据）。"""
    aid = agent_profile_service._check_id(agent_id)
    agent_profile_service.get_agent(aid)
    folder = agent_profile_service.sessions_dir(aid)
    totals = {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0,
              "rounds": 0, "session_count": 0}
    if not folder.is_dir():
        return totals
    for path in folder.glob("*.json"):
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        if not isinstance(data, dict):
            continue
        messages = data.get("messages")
        messages = messages if isinstance(messages, list) else []
        session_rounds = 0
        for m in messages:
            if not isinstance(m, dict) or m.get("role") != "assistant":
                continue
            work = m.get("work")
            usage = work.get("usage") if isinstance(work, dict) else None
            if not isinstance(usage, dict):
                continue
            session_rounds += 1
            totals["rounds"] += 1
            for key in ("prompt_tokens", "completion_tokens", "total_tokens"):
                value = usage.get(key)
                if isinstance(value, (int, float)) and not isinstance(value, bool):
                    totals[key] += int(value)
        if session_rounds:
            totals["session_count"] += 1
    return totals


def rename_session(agent_id: str, session_id: str, title: str) -> dict:
    """手动给会话命名（落盘 title 字段；列表展示优先用命名，未命名回落首条消息）。"""
    aid = agent_profile_service._check_id(agent_id)
    sid = _check_session_id(session_id)
    agent_profile_service.get_agent(aid)
    text = str(title or "").strip()
    if not text:
        raise AgentChatError("AGENT_CHAT_TITLE_EMPTY", "会话名称不能为空")
    if len(text) > _TITLE_MAX:
        raise AgentChatError(
            "AGENT_CHAT_TITLE_TOO_LONG", f"会话名称过长（上限 {_TITLE_MAX} 字符）")
    session = _load_session(aid, sid)
    session["title"] = text
    _save_session(aid, session)
    return {"ok": True, "session_id": sid, "title": text}


def auto_title_session(agent_id: str, session_id: str = "") -> dict:
    """用模型把会话内容压成简短名称（10 字内中文），落盘 title 字段。

    模型不可用 / 调用失败时报 AGENT_CHAT_TITLE_FAILED；模型返回空时
    回落首条消息截断，保证总有可用名称。"""
    aid = agent_profile_service._check_id(agent_id)
    sid = _check_session_id(session_id)
    session = _load_session(aid, sid)
    user_text = assistant_text = ""
    for m in session["messages"]:
        if not isinstance(m, dict):
            continue
        if m.get("role") == "user" and not user_text:
            user_text = str(m.get("content") or "").split(_ATTACHMENT_MARK, 1)[0].strip()
        elif m.get("role") == "assistant" and not assistant_text:
            assistant_text = str(m.get("content") or "").strip()
    if not user_text:
        raise AgentChatError("AGENT_CHAT_TITLE_NO_MESSAGES", "会话没有可命名的消息")
    # 档案级 model_override 已并入 resolve 结果，直接跟随该 Agent 的对话模型
    model_cfg = agent_profile_service.resolve(aid)
    title = ""
    try:
        result = llm_service.chat(
            "请为以下对话生成一个简洁的中文标题（不超过 10 个字，不带引号与结尾标点），"
            "只输出标题本身：\n"
            f"用户：{user_text[:300]}\n助手：{assistant_text[:300]}",
            model=str(model_cfg.get("model") or ""),
            base_url=str(model_cfg.get("base_url") or ""),
            api_key=str(model_cfg.get("api_key") or ""),
            temperature=0.3,
            max_tokens=32,
            protocol=str(model_cfg.get("protocol") or "chat_completions"),
            timeout=15.0,
        )
        title = str(result.get("content") or "").strip().strip("\"'“”‘’ ")
    except llm_service.LLMError as e:
        raise AgentChatError("AGENT_CHAT_TITLE_FAILED",
                              f"AI 命名失败：{e.message or e}") from None
    if not title:
        title = _session_title(session["messages"])
    if len(title) > _TITLE_MAX:
        title = title[:_TITLE_MAX]
    session["title"] = title
    _save_session(aid, session)
    return {"ok": True, "session_id": sid, "title": title}


# ---------------------------------------------------------------- 选项与附件
def _normalize_options(raw) -> dict:
    if raw is None:
        return {"mode": "manual", "readonly": False, "reasoning_effort": "",
                "model": "", "unattended": False, "canvas_mode": "manual"}
    if not isinstance(raw, dict):
        raise AgentChatError("AGENT_CHAT_OPTION_INVALID", "options 必须是对象")
    # 旧客户端只传 readonly：False 时保持旧的直接执行语义；新客户端显式传 mode。
    if "mode" in raw:
        mode = str(raw.get("mode") or "manual").strip().lower()
        if mode not in {"manual", "auto", "full"}:
            raise AgentChatError(
                "AGENT_CHAT_OPTION_INVALID", "mode 必须是 manual / auto / full 之一")
    else:
        mode = "auto" if not bool(raw.get("readonly")) else "manual"
    readonly = bool(raw.get("readonly")) if "readonly" in raw else False
    effort = str(raw.get("reasoning_effort") or "").strip().lower()
    if effort and effort not in llm_service._REASONING_EFFORTS:
        raise AgentChatError(
            "AGENT_CHAT_OPTION_INVALID",
            "reasoning_effort 必须是 " + " / ".join(llm_service._REASONING_EFFORTS) + " 之一",
        )
    # 画布执行模式（与 mode 互不覆盖）：read 剥画布写工具 / manual 建议卡 / auto 自动应用；
    # 缺省 manual，非法值静默回退 manual（画布模式是增强通道，不阻断主对话）
    canvas_mode = str(raw.get("canvas_mode") or "").strip().lower()
    if canvas_mode not in {"read", "manual", "auto"}:
        canvas_mode = "manual"
    # 请求级模型切换：传模型条目 ID（llm.list 的 id），空串表示沿用全局激活模型
    raw_model = raw.get("model")
    if raw_model is not None and raw_model != "" and not isinstance(raw_model, str):
        raise AgentChatError(
            "AGENT_CHAT_OPTION_INVALID", "options.model 必须是模型条目 ID（字符串）")
    model_override = str(raw_model or "").strip()[:64]
    return {
        "mode": mode, "readonly": readonly,
        "reasoning_effort": effort, "model": model_override,
        "unattended": bool(raw.get("unattended")),
        "canvas_mode": canvas_mode,
    }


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
    return [
        token for token in tools
        if token not in _READONLY_BLOCKED_TOOLS
        and not token.strip().startswith("agentref:")
    ]


def _filter_canvas_readonly_tools(tools: list) -> list:
    """画布只读模式：从工具清单里剥掉 canvas 写工具条目，保留 CANVAS_READONLY_TOOLS。

    通配条目 canvas:* 展开为只读子集（通配展开在 run_agent._build_tools 做全量，
    这里先按白名单收敛，避免只读档漏掉写工具）。"""
    readonly = workflow_agent_service.CANVAS_READONLY_TOOLS
    out: list = []
    for token in tools:
        text = str(token or "").strip()
        if not text.startswith("canvas:"):
            out.append(token)
            continue
        name = text.split(":", 1)[1].strip()
        if name == "*":
            out.extend(f"canvas:{n}" for n in sorted(readonly))
        elif name in readonly:
            out.append(token)
    return out


def _finalize_canvas_turn(canvas_ctx: dict, mode: str) -> dict:
    """画布语境轮末收尾（draft 会话状态机在 workflow_agent_service）：

    - read：不生成、不返回建议单，草稿不动；
    - manual：未 finish 但草稿有 diff 时自动 _finish_proposal，建议卡经 payload 回传；
    - auto：建议单校验通过时自动 apply（revision CAS + 快照，可撤销），
      成功保留 workflow 文档供前端刷新画布；冲突/过期标 stale 并回传原因。
    返回 payload 的 canvas 段；auto_applied / auto_apply_error / workflow / revision
    按实际情况选择性带上。"""
    wid = str(canvas_ctx.get("workflow_id") or "")
    sid = str(canvas_ctx.get("session_id") or "")
    session = canvas_ctx.get("session") or {}
    workflow = canvas_ctx.get("workflow") or {}
    proposal = session.get("proposal") if isinstance(session, dict) else None
    auto_applied = False
    auto_apply_error = ""
    saved_workflow = None
    if mode == "read":
        # 只读模式：清掉旧建议，不生成、不应用
        proposal = None
        session["proposal"] = None
    else:
        # 已应用/已撤销的旧建议不再回传，避免建议卡重复展示
        if proposal and (proposal.get("applied") or proposal.get("undone")):
            proposal = None
        if not proposal:
            diff = workflow_agent_service._diff(session["base"], session["draft"])
            if diff["changes"]:
                # 模型没有显式 finish_proposal，但草稿已有变化：仍生成建议，避免修改丢失
                workflow_agent_service._finish_proposal(
                    session, {"summary": "根据对话生成的画布修改"})
                proposal = session.get("proposal")
        if proposal and int(session.get("base_revision") or 0) != int(workflow.get("revision") or 1):
            # 磁盘版本变化：建议单过期，不可直接应用
            proposal["stale"] = True
            proposal["can_apply"] = False
    if (mode == "auto" and proposal and bool(proposal.get("can_apply"))
            and not proposal.get("stale")):
        try:
            applied = workflow_agent_service.apply_proposal(
                wid, sid, str(proposal.get("id") or ""),
                int(proposal.get("base_revision") or 0))
        except workflow_agent_service.WorkflowChatError as e:
            # 自动应用失败不写盘：把原因写进 canvas 段回传；冲突/过期提示重新生成
            auto_apply_error = e.message or e.code
            if e.code in ("WORKFLOW_CONFLICT", "PROPOSAL_STALE"):
                proposal["stale"] = True
                proposal["can_apply"] = False
        else:
            proposal["auto_applied"] = True
            auto_applied = True
            saved_workflow = applied.get("workflow")
    payload = {
        "workflow_id": wid,
        "session_id": sid,
        "proposal": workflow_agent_service._public_proposal(proposal) if proposal else None,
        "auto_applied": auto_applied,
    }
    if auto_apply_error:
        payload["auto_apply_error"] = auto_apply_error
    if auto_applied and saved_workflow is not None:
        # 只有自动应用成功才回传完整文档，前端据此刷新画布
        payload["workflow"] = saved_workflow
        payload["revision"] = int(saved_workflow.get("revision") or 1)
    return payload



# ---------------------------------------------------------------- 调试上下文
def _debug_session_id(context: dict) -> str:
    """调试上下文不再单开 `debug-` 会话：统一落到主会话 main。

    节点调试、直接聊天、工作流节点运行共用同一份上下文（同一 Agent 一条 main）；
    context 仅用于给 LLM 注入"当前在调试某工作流/节点"的系统提示词（_context_text），
    不影响会话归属。历史 debug-*.json 不再产生（存量文件按约定丢弃不管）。
    """
    return _MAIN_SESSION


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


# ---------------------------------------------------------------- 请求级技能 / 引用文件
def _merge_skills(profile_skills, request_skills) -> list:
    """请求技能并入 profile 技能：保留 profile 顺序，追加请求独有的技能，去重。

    合并结果写回 data["skills"]，_skill_prompt 与 skill_load 工具的允许集随之生效。"""
    base = [str(s).strip() for s in (profile_skills or []) if str(s).strip()]
    seen = set(base)
    merged = list(base)
    for s in (request_skills or []):
        text = str(s).strip()
        if text and text not in seen:
            seen.add(text)
            merged.append(text)
    return merged


def _context_files_root(workspace_root) -> Path | None:
    """把 profile 工作区（相对/绝对）解析成项目根下的绝对目录；无效返回 None。"""
    raw = str(workspace_root or "").strip()
    if not raw:
        return None
    root = Path(raw).expanduser()
    if not root.is_absolute():
        root = workflow_service.project_root() / root
    try:
        root = root.resolve()
    except OSError:
        return None
    return root if root.is_dir() else None


def _read_context_file(target: Path) -> str:
    """读取引用文件内容：二进制/越限只给一行说明，文本按上限截断。"""
    try:
        raw = target.open("rb").read(_CONTEXT_FILE_BYTES + 1)
    except OSError as e:
        return f"（文件读取失败：{e}）"
    size = target.stat().st_size
    if b"\x00" in raw:
        return f"（二进制文件，{size} 字节，不内联内容）"
    text = raw.decode("utf-8", errors="replace")
    if len(raw) > _CONTEXT_FILE_BYTES:
        text = text[:_CONTEXT_FILE_BYTES] + "\n…（内容已截断）"
    return text


def _summarize_dir(target: Path, limit: int = _CONTEXT_DIR_ENTRIES) -> str:
    """列目录结构，为小文本文件内联摘要；超限时截断。"""
    try:
        listing = agent_service.list_workspace(str(target), limit=limit)
    except agent_service.AgentError as e:
        return f"（目录读取失败：{e.message or e.code}）"
    lines: list[str] = []
    for entry in listing.get("entries") or []:
        etype = entry.get("type")
        epath = str(entry.get("path") or "")
        if not epath:
            continue
        if etype == "dir":
            lines.append(f"  [目录] {epath}/")
            continue
        abs_p = target / epath
        size = int(entry.get("size") or 0)
        if size <= 4096 and abs_p.suffix.lower() in _CONTEXT_TEXT_EXTS:
            snippet = _read_context_file(abs_p).strip().replace("\n", " ")
            if len(snippet) > 200:
                snippet = snippet[:200] + "…"
            lines.append(f"  [文件] {epath}（{size}B）：{snippet}")
        else:
            lines.append(f"  [文件] {epath}（{size}B）")
    if not lines:
        return "（空目录）"
    text = "\n".join(lines)
    if listing.get("truncated"):
        text += "\n  …（目录结构已截断）"
    return text


def _context_files_block(context_files, workspace_root) -> str:
    """把 @ 引用的工作区文件/文件夹读成系统提示词附加块；越界/不存在/超限给一行说明。"""
    paths = [str(p).strip() for p in (context_files or []) if str(p or "").strip()]
    if not paths:
        return ""
    root = _context_files_root(workspace_root)
    if root is None:
        return ""
    lines = [
        "【本次 @ 引用文件/文件夹】以下为你在本次对话中用 @ 引用的工作区文件或文件夹内容，"
        "请结合其内容作答；目录仅给出结构与小文本文件摘要。"
    ]
    for idx, rel in enumerate(paths):
        if idx >= _MAX_CONTEXT_FILES:
            lines.append(f"- {rel}：（引用数超过上限 {_MAX_CONTEXT_FILES}，已省略）")
            continue
        try:
            target = agent_service._resolve_workspace_path(rel, root, must_exist=True)
        except RuntimeError as e:
            lines.append(f"- {rel}：无法读取（{e}）")
            continue
        if target.is_file():
            lines.append(f"### 文件：{rel}\n{_read_context_file(target)}")
        elif target.is_dir():
            lines.append(f"### 文件夹：{rel}\n{_summarize_dir(target)}")
        else:
            lines.append(f"- {rel}：路径不存在或类型未知")
    block = "\n\n".join(lines)
    if len(block) > _CONTEXT_TOTAL_CHARS:
        block = block[:_CONTEXT_TOTAL_CHARS] + "\n\n…（@ 引用内容过多，已整体截断）"
    return block


# ---------------------------------------------------------------- 对话
def _chat_turn(agent_id: str, message: str, session_id: str = "",
               options: dict | None = None, attachments: list | None = None,
               context: dict | None = None, skills: list | None = None,
               context_files: list | None = None, request_id: str = "",
               event_sink=None, cancel_event: threading.Event | None = None,
               resume: bool = False) -> dict:
    """执行一轮全局 Agent 对话，并把 user/assistant 文本追加到持久会话。

    单轮执行体（不含会话排队/接力）；排队语义由 chat() / enqueue() / _relay_queue() 承担。

    skills：请求级临时技能（并入 profile 技能，仅本轮生效，不持久化）。
    context_files：请求级 @ 引用的工作区文件/文件夹（相对 workspace 根），本轮注入系统提示词。
    request_id：本次请求标识；event_sink(event, payload) 用于向外抛流式增量/阶段事件。
    resume：断点续跑——以会话检查点（message 级状态）接上本轮未完成的工具调用继续执行；
    无检查点时退化为普通续写轮（兜底提示词）。"""
    aid = agent_profile_service._check_id(agent_id)
    text = str(message or "").strip()

    opts = _normalize_options(options)
    safe_attachments = _prepare_attachments(attachments)
    # 允许纯附件发送（如只发图片）：消息与附件至少有一个非空；续跑轮允许空消息
    if not resume and not text and not safe_attachments:
        raise AgentChatError("AGENT_CHAT_MESSAGE_EMPTY", "请输入消息或附加文件")
    # 先解析定义：不存在时立即报错，避免创建孤立会话
    profile = agent_profile_service.resolve(aid)

    sid = str(session_id or "").strip()
    if not sid and isinstance(context, dict):
        sid = _debug_session_id(context)
    sid = _check_session_id(sid)

    session = _load_session(aid, sid)
    # 断点续跑：取会话检查点；无检查点（旧会话 / 早期报错轮）退化为普通续写轮
    resume_ckpt: dict | None = None
    if resume:
        ck = session.get("checkpoint")
        if isinstance(ck, dict) and isinstance(ck.get("messages"), list) and ck["messages"]:
            resume_ckpt = ck
        else:
            resume = False
            text = _RESUME_FALLBACK_PROMPT
    if resume and resume_ckpt is not None:
        # 历史只取本轮之前：排除末尾的本轮 user 消息（及其后可能的 incomplete 占位）
        _last_user = -1
        for _i in range(len(session["messages"]) - 1, -1, -1):
            if session["messages"][_i].get("role") == "user":
                _last_user = _i
                break
        _hist_pool = (session["messages"] if _last_user < 0
                      else session["messages"][:_last_user])
    else:
        _hist_pool = session["messages"]
    # 历史消息（保留 ts/work 落盘字段）与已压缩摘要：超阈值时先压缩再交给模型
    hist_source = [
        m for m in _hist_pool
        if m.get("role") in ("user", "assistant") and str(m.get("content") or "").strip()
    ]
    summary = str(session.get("summary") or "")

    context_text = _context_text(context)
    system_prompt = str(profile.get("system_prompt") or "").strip()
    if context_text:
        system_prompt = f"{system_prompt}\n\n{context_text}".strip() if system_prompt else context_text

    workspace = str(profile.get("workspace") or "").strip()
    if not workspace:
        workspace = str(workflow_service.project_root()
                        / "data" / "workspaces" / "agents" / aid)
    # @ 引用的文件/文件夹 → 追加到系统提示词（越界/缺失/超限只给一行说明）
    files_block = _context_files_block(context_files, workspace)
    if files_block:
        system_prompt = f"{system_prompt}\n\n{files_block}".strip() if system_prompt else files_block
    # 长期记忆注入：全局共享 + 该 Agent 专属（memory_service 负责截断；全空则返回空串）
    memory_block = memory_service.compose_block(aid)
    if memory_block:
        system_prompt = f"{system_prompt}\n\n{memory_block}".strip() if system_prompt else memory_block
    # full 完全自主档：追加「不反问」指引（unattended 无同类提示，full 单独注入即可）
    if opts["mode"] == "full":
        full_block = (
            "完全自主执行模式：不要向用户反问（反问工具不可用）。"
            "遇到不确定或歧义时，自主做出最合理的判断并继续执行；"
            "在最终答复中说明所做出的假设与尚未验证的项。")
        system_prompt = (f"{system_prompt}\n\n{full_block}".strip()
                         if system_prompt else full_block)
    # 画布语境：档案 tools 含 canvas: 条目 且 档案 workflow_id 非空 同时满足才授予
    # （无 canvas 条目不回退全量，画布能力不进 shell/桌面危险工具面）；
    # draft 会话跟 Agent 走（会话键 agent_<aid>，不跟每轮消息走），画布实时上下文每轮现读
    canvas_ctx = None
    canvas_mode = opts["canvas_mode"]
    bound_wid = str(profile.get("workflow_id") or "").strip()
    if bound_wid and any(str(t or "").startswith("canvas:")
                         for t in (profile.get("tools") or [])):
        try:
            ctx = workflow_agent_service._open_chat_session(
                bound_wid, f"agent_{aid}", {"mode": canvas_mode})
            canvas_ctx = {
                "workflow_id": bound_wid,
                "session_id": f"agent_{aid}",
                "session": ctx["session"],
                "workflow": ctx["workflow"],
                "draft_reset": bool(ctx.get("draft_reset")),
            }
        except workflow_agent_service.WorkflowChatError:
            # 绑定的工作流已删除/不存在：按未绑定处理（失效即空），本轮不注入画布语境
            canvas_ctx = None
    if canvas_ctx is not None:
        # 画布纪律 preamble + 画布实时上下文（节点 schema / 画布快照 / 最近运行）+ 浏览器状态行
        canvas_block = "\n\n".join([
            workflow_agent_service.canvas_preamble(canvas_mode),
            workflow_chat_service.build_context(
                canvas_ctx["session"]["draft"], canvas_ctx["workflow_id"]),
            workflow_agent_service._canvas_browser_status_line(
                canvas_ctx["workflow_id"]),
        ])
        system_prompt = f"{system_prompt}\n\n{canvas_block}".strip() if system_prompt else canvas_block
    # 请求级技能并入 profile 技能（仅本轮生效，不落盘）
    merged_skills = _merge_skills(profile.get("skills"), skills)
    # 请求级模型切换：优先用请求指定模型，其次档案 model_override，最后跟随 profile（= resolve 后的激活模型）
    _model_id = opts["model"] or str(profile.get("model_override") or "")
    model_cfg = llm_service.get_model_config(_model_id) if _model_id else profile
    # 单条消息字符上限按模型 max_input_tokens 动态推导（未配置时回退 8000），
    # 避免写死 8000 与模型上下文能力（如 456704 tokens）脱钩
    _limit = llm_service.message_char_limit(
        model_cfg.get("max_input_tokens", profile.get("max_input_tokens") or 0))
    if len(text) > _limit:
        raise AgentChatError(
            "AGENT_CHAT_MESSAGE_TOO_LONG", f"消息过长（上限 {_limit} 字符）")
    # 图片附件能力校验：当前模型未勾选「支持图片输入」时提前拒绝，
    # 避免走到 API 才报 400 / 图片被静默忽略
    has_image_att = any(str(a.get("type") or "") == "image" for a in safe_attachments)
    if has_image_att and not bool(model_cfg.get("vision")):
        raise AgentChatError(
            "AGENT_CHAT_MODEL_NO_VISION",
            "当前模型未启用「支持图片输入」，无法发送图片。"
            "请到 设置→AI 模型设置 勾选对应模型的「支持图片输入」，或切换支持视觉的模型")
    data = {
        "prompt": text,
        "system_prompt": system_prompt,
        "model": str(model_cfg.get("model") or ""),
        "base_url": str(model_cfg.get("base_url") or ""),
        "api_key": str(model_cfg.get("api_key") or ""),
        # 模型条目提供温度/输出上限/协议/思考等级时优先跟随所选模型；
        # Agent 档案显式设置过的 max_tokens（非默认值）仍优先。
        "temperature": model_cfg.get("temperature", 0.7),
        "max_tokens": profile.get("max_tokens") if not _model_id else (
            profile.get("max_tokens") if profile.get("max_tokens") not in (None, 4096, 65536)
            else (model_cfg.get("max_tokens") or 4096)),
        "max_input_tokens": model_cfg.get("max_input_tokens",
                                           profile.get("max_input_tokens") or 0),
        "reasoning_effort": (opts["reasoning_effort"]
                             or str(profile.get("reasoning_effort") or "")
                             or str(model_cfg.get("reasoning_effort") or "")),
        "protocol": str(model_cfg.get("protocol") or "chat_completions"),
        # 视觉能力（模型条目勾选）：run_agent 据此把 browser_screenshot 结果
        # 以压缩图像 part 回传给模型（"看见"页面），非视觉模型保持纯文本
        "vision": bool(model_cfg.get("vision")),
        "max_steps": profile.get("max_steps"),
        "tools": _filter_tools(list(profile.get("tools") or []), opts["readonly"]),
        "tool_params": profile.get("tool_params") or {},
        "knowledge": profile.get("knowledge") or [],
        "knowledge_bases": profile.get("knowledge_bases") or [],
        "skills": merged_skills,
        "workspace": workspace,
    }
    # save_memory 工具：全局 Agent 恒可用（不走工具白名单），只读模式停用；
    # 手动审批模式下它在 _APPROVAL_REQUIRED_TOOLS 里，写入前逐次确认
    # ask_user 工具：全局 Agent 恒可用（非 readonly 时），不进审批列表（反问本身即用户交互）；
    # 无人值守（如被父 Agent 作为子 Agent 调用）与 full 完全自主档不提供反问工具，避免阻塞等待用户
    if not opts["readonly"]:
        data["tools"].append("builtin:save_memory")
        if not opts["unattended"] and opts["mode"] != "full":
            data["tools"].append("builtin:ask_user")
            # 任意步骤暂停：与 ask_user 同条件提供（无人值守 / 完全自主档不暴露）
            data["tools"].append("builtin:interrupt")
        data["memory_agent_id"] = aid
    # 画布语境：canvas: 工具条目标定位到绑定工作流的 draft 会话；
    # read 档剥掉 canvas 写工具条目（保留 CANVAS_READONLY_TOOLS 读工具）
    if canvas_ctx is not None:
        data["canvas_session"] = {
            "workflow_id": canvas_ctx["workflow_id"],
            "session_id": canvas_ctx["session_id"],
            "agent_id": aid,
        }
        data["canvas_mode"] = canvas_mode
        if canvas_mode == "read":
            data["tools"] = _filter_canvas_readonly_tools(data["tools"])
    timeout = float(profile.get("timeout") or _DEFAULT_TIMEOUT)
    rid = str(request_id or uuid.uuid4().hex)
    # 取消通道：登记进行中请求，前端「停止」按钮经 cancel() 置位事件；
    # 外部传入 cancel_event（父运行取消事件）时直接复用，实现父取消联动子运行
    cancel_event = cancel_event if cancel_event is not None else threading.Event()
    with _inflight_lock:
        _inflight[rid] = {"cancel_event": cancel_event, "agent_id": aid, "session_id": sid}

    # ---- 断点检查点：轮内 message 级状态增量落盘 ----
    # 正常收尾后置 None；报错/取消/崩溃残留时保留，「继续」据此接上未完成的工具调用。
    # 续跑轮以旧检查点消息为起点；普通轮从空列表开始，由 message_hook 逐条追加。
    ckpt: dict = {
        "status": "running", "request_id": rid, "saved_at": _now(),
        "messages": deepcopy(resume_ckpt["messages"]) if resume_ckpt else [],
    }
    ckpt_ts = [0.0]

    def _mask_tool_text(text: str) -> str:
        try:
            return workflow_service._mask_secrets({"v": text})["v"]
        except Exception:  # noqa: BLE001 —— 脱敏失败不阻断落盘
            return text

    def _trim_ckpt() -> None:
        """检查点裁剪：条数超限保留首个 user + 尾部窗口（丢弃开头无父 assistant 的 tool）；
        字符超限把工具结果截断到 2000 字（检查点只服务续跑，不追求完整重放）。"""
        msgs = ckpt["messages"]
        if len(msgs) > _CHECKPOINT_MAX_MESSAGES:
            head = [msgs[0]] if msgs and msgs[0].get("role") == "user" else []
            rest = msgs[len(head):]
            tail = rest[-(_CHECKPOINT_MAX_MESSAGES - len(head)):]
            while tail and tail[0].get("role") == "tool":
                tail.pop(0)
            msgs[:] = head + tail
        while len(json.dumps(ckpt["messages"], ensure_ascii=False)) > _CHECKPOINT_MAX_CHARS:
            truncated = False
            for m in ckpt["messages"]:
                content = str(m.get("content") or "")
                if m.get("role") == "tool" and len(content) > 2000:
                    m["content"] = content[:2000] + "…(检查点截断)"
                    truncated = True
            if not truncated or len(ckpt["messages"]) <= 2:
                break

    def _persist_ckpt(force: bool = False) -> None:
        now = time.monotonic()
        if not force and now - ckpt_ts[0] < _PARTIAL_PERSIST_SECONDS:
            return
        ckpt_ts[0] = now
        ckpt["saved_at"] = _now()
        try:
            session["checkpoint"] = ckpt
            session["updated_at"] = ckpt["saved_at"]
            _save_session(aid, session)
        except Exception:  # noqa: BLE001 —— 检查点落盘失败不回滚、不打断对话
            pass

    def _on_message(msg) -> None:
        if not isinstance(msg, dict):
            return
        role = str(msg.get("role") or "")
        if role not in ("user", "assistant", "tool"):
            return
        rec: dict = {"role": role}
        content = msg.get("content")
        if role == "tool":
            rec["content"] = _mask_tool_text(str(content or ""))
            rec["tool_call_id"] = str(msg.get("tool_call_id") or "")
            rec["name"] = str(msg.get("name") or "")
        else:
            rec["content"] = "" if content is None else str(content)
            if role == "assistant" and msg.get("tool_calls"):
                rec["tool_calls"] = deepcopy(msg["tool_calls"])
        ckpt["messages"].append(rec)
        _trim_ckpt()
        # tool 结果落盘即强制写盘：工具执行期间可能长时间停在审批等待
        _persist_ckpt(force=(role == "tool"))

    delta_buffer: dict[int, list[str]] = {}
    reasoning_buffer: dict[int, list[str]] = {}
    last_flush = [time.monotonic()]
    last_reasoning_flush = [time.monotonic()]
    # 工作记录：从事件流收集工具调用与总耗时，随助手消息落盘
    tool_names: list[str] = []
    agent_end_info: dict = {}
    # 过程明细（work.detail）：思考全文 / 工具调用 / 正文，按事件到达顺序追加
    detail: list[dict] = []
    thinking_full: dict[int, list[str]] = {}     # 各轮思考增量原文（不清空）
    round_text_parts: list[str] = []             # 当前轮正文增量累积
    streamed_text_parts: list[str] = []          # 全程正文增量（不清空；取消时据此落盘「已停止」）
    detail_tools: dict[str, list[int]] = {}      # 工具名 -> detail 中 running 条目下标
    # 本轮创建的审批 id：异常/超时退出时统一清理，避免残留 pending
    owned_approvals: set[str] = set()
    # 本轮创建的反问 id：异常/取消退出时统一清理，避免残留 pending
    owned_user_inputs: set[str] = set()
    # 本轮创建的暂停 id：异常/取消退出时统一清理，避免残留 pending
    owned_interrupts: set[str] = set()
    # 反问 detail 条目跟踪：tool_call_id -> detail 中 question 条目引用
    question_details: dict[str, dict] = {}

    def _emit(event_name: str, **fields) -> None:
        if event_sink is None:
            return
        try:
            event_sink(event_name, {"request_id": rid, "agent_id": aid, **fields})
        except Exception:  # noqa: BLE001 —— 事件广播绝不影响 Agent 执行
            pass

    def _approve_tool(entry: dict, name: str, args: dict) -> dict:
        """run_agent 的 before_tool 钩子：危险工具阻塞等待用户决定。"""
        full_name = str(entry.get("name") or name)
        if entry.get("kind") == "builtin":
            full_name = f"builtin:{entry.get('builtin') or name}"
        elif entry.get("kind") == "browser":
            full_name = f"browser:{entry.get('browser') or name}"

        # ---- ask_user 拦截：反问工具不进审批列表，阻塞等待用户作答 ----
        if full_name == "builtin:ask_user":
            question = {
                "prompt": str(args.get("prompt") or ""),
                "options": [str(o) for o in (args.get("options") or [])],
                "multi": bool(args.get("multi", False)),
                "allow_input": bool(args.get("allow_input", True)),
            }
            pending_id = uuid.uuid4().hex
            event = threading.Event()
            with _user_inputs_lock:
                _pending_user_inputs[pending_id] = {
                    "event": event, "resolved": False, "cancelled": False,
                    "answer": "", "chosen_option": "",
                    "request_id": rid, "agent_id": aid,
                    "tool_call_id": str(entry.get("name") or name),
                    "question": question,
                    "created_at": time.monotonic(),
                }
            owned_user_inputs.add(pending_id)
            _emit("ask_user_request", pending_id=pending_id,
                  tool_call_id=str(entry.get("name") or name),
                  question=question, status="pending")
            # 阻塞等待用户作答（超时上限 _ASK_USER_TIMEOUT；测试可 monkeypatch 缩短）；
            # 等待期间同时监听该 run 的 cancel_event——cancel 触发时 cancel() 会
            # 置位本 pending 的 event 并标记 cancelled，此处唤醒后走取消路径
            event.wait(_ASK_USER_TIMEOUT)
            with _user_inputs_lock:
                item = _pending_user_inputs.pop(pending_id, None)
            owned_user_inputs.discard(pending_id)
            if item is None:
                # 被外部清理（如 _cleanup_user_inputs）先行弹出，按取消处理
                _emit("ask_user_resolved", pending_id=pending_id,
                      tool_call_id=str(entry.get("name") or name),
                      status="cancelled")
                return {"tool_result": {"answered": False, "reason": "cancelled",
                                        "note": "运行已停止"}}
            if item.get("cancelled"):
                _emit("ask_user_resolved", pending_id=pending_id,
                      tool_call_id=str(entry.get("name") or name),
                      status="cancelled")
                return {"tool_result": {"answered": False, "reason": "cancelled",
                                        "note": "运行已停止"}}
            if not event.is_set():
                # 等待超时且用户未作答
                _emit("ask_user_resolved", pending_id=pending_id,
                      tool_call_id=str(entry.get("name") or name),
                      status="timeout")
                return {"tool_result": {"answered": False, "reason": "timeout",
                                        "note": "用户未作答，请基于已有信息继续或结束"}}
            # 正常作答：组装 observation
            answer_text = item.get("answer", "")
            chosen = item.get("chosen_option", "")
            obs: dict = {"answered": True}
            if answer_text:
                obs["answer"] = answer_text
            if chosen:
                obs["chosen_option"] = chosen
            _emit("ask_user_resolved", pending_id=pending_id,
                  tool_call_id=str(entry.get("name") or name),
                  status="answered", answer=answer_text or None,
                  chosen_option=chosen or None)
            return {"tool_result": obs}

        # ---- interrupt 拦截：任意步骤暂停，阻塞等待用户确认后再继续 ----
        if full_name == "builtin:interrupt":
            reason = str(args.get("reason") or "").strip()
            options = [str(o).strip() for o in (args.get("options") or [])
                       if str(o).strip()]
            pending_id = uuid.uuid4().hex
            event = threading.Event()
            with _interrupts_lock:
                _pending_interrupts[pending_id] = {
                    "event": event, "resolved": False, "cancelled": False,
                    "answer": "", "chosen_option": "",
                    "request_id": rid, "agent_id": aid,
                    "tool_call_id": str(entry.get("name") or name),
                    "reason": reason, "options": options,
                    "created_at": time.monotonic(),
                }
            owned_interrupts.add(pending_id)
            _emit("interrupt_request", pending_id=pending_id, tool=full_name,
                  reason=reason, options=options,
                  tool_call_id=str(entry.get("name") or name), status="pending")
            event.wait(_INTERRUPT_WAIT_SECONDS)
            with _interrupts_lock:
                item = _pending_interrupts.pop(pending_id, None)
            owned_interrupts.discard(pending_id)
            if item is None:
                _emit("interrupt_resolved", pending_id=pending_id, status="cancelled")
                return {"tool_result": {"resumed": False, "reason": "cancelled",
                                        "note": "运行已停止"}}
            if item.get("cancelled"):
                _emit("interrupt_resolved", pending_id=pending_id, status="cancelled")
                return {"tool_result": {"resumed": False, "reason": "cancelled",
                                        "note": "运行已停止"}}
            if not event.is_set():
                _emit("interrupt_resolved", pending_id=pending_id, status="timeout")
                return {"tool_result": {"resumed": False, "reason": "timeout",
                                        "note": "用户未响应，请总结现状并结束本轮"}}
            answer_text = item.get("answer", "")
            chosen = item.get("chosen_option", "")
            resumed = chosen != _INTERRUPT_STOP
            _emit("interrupt_resolved", pending_id=pending_id,
                  status="resumed" if resumed else "stopped",
                  answer=answer_text or None, chosen_option=chosen or None)
            obs: dict = {"resumed": resumed}
            if answer_text:
                obs["answer"] = answer_text
            if chosen and chosen != _INTERRUPT_STOP:
                obs["chosen"] = chosen
            if not resumed:
                obs["note"] = "用户选择放弃本步，请据此调整或结束，不要继续执行原计划"
            return {"tool_result": obs}

        if opts["mode"] != "manual" or full_name not in _APPROVAL_REQUIRED_TOOLS:
            return {"approved": True}
        pending_id = uuid.uuid4().hex
        event = threading.Event()
        with _approvals_lock:
            _pending_approvals[pending_id] = {
                "event": event, "resolved": False, "approved": False,
                "request_id": rid, "agent_id": aid,
                "tool": full_name, "args": args,
                "created_at": time.monotonic(),
            }
        owned_approvals.add(pending_id)
        _emit("approval_request", pending_id=pending_id, tool=full_name,
              args=workflow_service._mask_secrets(args), status="pending")
        approved = event.wait(_APPROVAL_WAIT_SECONDS)
        with _approvals_lock:
            item = _pending_approvals.pop(pending_id, None)
        owned_approvals.discard(pending_id)
        if not approved:
            _emit("approval_resolved", pending_id=pending_id,
                  tool=full_name, approved=False, reason="timeout")
            return {
                "approved": False,
                "reason": "用户未在 10 分钟内确认，已自动拒绝该操作；请告知用户操作未执行。",
            }
        allowed = bool(item and item.get("approved"))
        _emit("approval_resolved", pending_id=pending_id,
              tool=full_name, approved=allowed,
              reason="user" if allowed else "rejected")
        if not allowed:
            return {
                "approved": False,
                "reason": "用户拒绝执行该操作；不要重试或绕过，请向用户说明未执行。",
            }
        return {"approved": True}

    def _cleanup_approvals() -> None:
        with _approvals_lock:
            for pending_id in list(owned_approvals):
                item = _pending_approvals.pop(pending_id, None)
                if item is not None:
                    item["resolved"] = True
                    item["approved"] = False
                    item["event"].set()
        owned_approvals.clear()

    def _cleanup_user_inputs() -> None:
        """清理本轮 owned 的反问 pending：run 异常/取消退出时统一 resolve（cancelled）。"""
        with _user_inputs_lock:
            for pending_id in list(owned_user_inputs):
                item = _pending_user_inputs.pop(pending_id, None)
                if item is not None and not item.get("resolved"):
                    item["resolved"] = True
                    item["cancelled"] = True
                    item["event"].set()
        owned_user_inputs.clear()

    def _cleanup_interrupts() -> None:
        """清理本轮 owned 的暂停 pending：run 异常/取消退出时统一 resolve（cancelled）。"""
        with _interrupts_lock:
            for pending_id in list(owned_interrupts):
                item = _pending_interrupts.pop(pending_id, None)
                if item is not None and not item.get("resolved"):
                    item["resolved"] = True
                    item["cancelled"] = True
                    item["event"].set()
        owned_interrupts.clear()

    def _flush_deltas(force: bool = False) -> None:
        now = time.monotonic()
        if not force and now - last_flush[0] < _STREAM_FLUSH_SECONDS:
            return
        last_flush[0] = now
        for round_no, parts in list(delta_buffer.items()):
            if not parts:
                continue
            chunk = "".join(parts)
            parts.clear()
            if chunk:
                _emit("delta", round=round_no, text=chunk)

    def _flush_reasoning(force: bool = False) -> None:
        now = time.monotonic()
        if not force and now - last_reasoning_flush[0] < _STREAM_FLUSH_SECONDS:
            return
        last_reasoning_flush[0] = now
        for round_no, parts in list(reasoning_buffer.items()):
            if not parts:
                continue
            chunk = "".join(parts)
            parts.clear()
            if chunk:
                _emit("reasoning", round=round_no, text=chunk)

    def _tool_args_str(args) -> str:
        """工具参数序列化为明细字符串；dict/None 走 JSON，其余回退 str()，失败兜底截断。"""
        base = args if isinstance(args, (dict,)) or args is None else str(args)
        try:
            text = json.dumps(base, ensure_ascii=False)
        except (TypeError, ValueError):
            text = str(args)
        return text[:_DETAIL_ARGS_CHARS]

    def _on_agent_event(record: dict) -> None:
        name = str(record.get("event") or "")
        if name == "model_delta":
            round_no = int(record.get("round") or 1)
            chunk = str(record.get("text") or "")
            delta_buffer.setdefault(round_no, []).append(chunk)
            round_text_parts.append(chunk)
            streamed_text_parts.append(chunk)
            _flush_deltas()
            _persist_partial()  # 节流写盘：正文增量不丢（进程中途被杀最多丢 2s 内增量）
            return
        if name == "reasoning_delta":
            round_no = int(record.get("round") or 1)
            reasoning_buffer.setdefault(round_no, []).append(str(record.get("text") or ""))
            # 思考原文与推理缓冲并列累积，供 model_end 统一落成 thinking 明细（不清空）
            thinking_full.setdefault(round_no, []).append(str(record.get("text") or ""))
            _flush_reasoning()
            return
        if name in ("model_end", "agent_end"):
            # 一轮/整轮结束（尤其即将进入工具调用）时立即冲刷剩余文本与思考
            _flush_deltas(force=True)
            _flush_reasoning(force=True)
            if name == "model_end":
                round_no = int(record.get("round") or 1)
                # 思考全文（若该轮有思考文本）
                think_parts = thinking_full.pop(round_no, None)
                if think_parts:
                    detail.append({
                        "kind": "thinking", "round": round_no,
                        "text": "".join(think_parts)[:_DETAIL_THINKING_CHARS],
                    })
                # 正文（若该轮有正文输出）
                text_chunk = "".join(round_text_parts).strip()
                round_text_parts.clear()
                if text_chunk:
                    detail.append({
                        "kind": "text", "round": round_no,
                        "content": text_chunk[:_DETAIL_TEXT_CHARS],
                    })
            if name == "agent_end":
                # 收尾兜底：冲刷未闭合的 thinking/text（agent_end 必伴随 model_end）
                for rno in sorted(thinking_full):
                    think_parts = thinking_full.pop(rno, [])
                    if think_parts:
                        detail.append({
                            "kind": "thinking", "round": rno,
                            "text": "".join(think_parts)[:_DETAIL_THINKING_CHARS],
                        })
                if round_text_parts:
                    text_chunk = "".join(round_text_parts).strip()
                    if text_chunk:
                        detail.append({
                            "kind": "text", "round": int(record.get("round") or 1),
                            "content": text_chunk[:_DETAIL_TEXT_CHARS],
                        })
                    round_text_parts.clear()
            # 轮次/整轮边界：强制落盘一次半成品（即将进入工具调用期间，页面可能长时间停留）
            _persist_partial(force=True)
        if name == "round_start":
            # 新轮开始：清空正文累积（与前端语义一致，防御性）
            round_text_parts.clear()
        if name in {
            "round_start", "model_end", "model_error", "model_retry",
            "tool_start", "tool_end", "agent_end", "agent_error", "cancelled",
        }:
            if name == "tool_start":
                tool_name = str(record.get("name") or "")
                if tool_name:
                    tool_names.append(tool_name)
                    # ask_user：生成 question 明细条目（不进 detail_tools 的普通工具渲染集合）
                    if tool_name == "builtin:ask_user" or tool_name == "ask_user":
                        args = record.get("args") or {}
                        if not isinstance(args, dict):
                            args = {}
                        round_no = int(record.get("round") or 1)
                        q_entry = {
                            "kind": "question", "round": round_no,
                            "tool_call_id": str(record.get("tool_call_id") or ""),
                            "prompt": str(args.get("prompt") or ""),
                            "options": [str(o) for o in (args.get("options") or [])],
                            "multi": bool(args.get("multi", False)),
                            "status": "running",
                        }
                        detail.append(q_entry)
                        question_details[str(record.get("tool_call_id") or tool_name)] = q_entry
                    else:
                        # 追加 running 条目并记录 args；按名称维护 running 下标供 tool_end 回填
                        entry = {
                            "kind": "tool", "name": tool_name, "status": "running",
                            "args": _tool_args_str(record.get("args")),
                        }
                        detail.append(entry)
                        detail_tools.setdefault(tool_name, []).append(len(detail) - 1)
            elif name == "tool_end":
                tool_name = str(record.get("name") or "")
                # ask_user 工具：回填 question 明细条目（不进 detail_tools 的普通工具渲染集合）
                if tool_name in ("builtin:ask_user", "ask_user"):
                    tc_id = str(record.get("tool_call_id") or "")
                    q_entry = question_details.get(tc_id)
                    if q_entry is not None:
                        duration_ms = record.get("duration_ms")
                        q_entry["status"] = "done"
                        if duration_ms is not None:
                            q_entry["duration_ms"] = duration_ms
                        result_preview = record.get("result_preview")
                        if result_preview:
                            try:
                                parsed = json.loads(result_preview)
                                if isinstance(parsed, dict):
                                    q_entry["answer"] = str(parsed.get("answer") or "")
                                    if parsed.get("chosen_option"):
                                        q_entry["chosen_option"] = str(parsed["chosen_option"])
                                    if parsed.get("reason"):
                                        q_entry["status"] = str(parsed["reason"])
                            except (json.JSONDecodeError, ValueError):
                                pass
                else:
                    idxs = detail_tools.get(tool_name)
                    target = None
                    if idxs:
                        # 取该名称最后一个 running 条目回填（同名多次调用时对应最近一次）
                        for idx in reversed(idxs):
                            candidate = detail[idx]
                            if (isinstance(candidate, dict)
                                    and candidate.get("kind") == "tool"
                                    and candidate.get("name") == tool_name
                                    and candidate.get("status") == "running"):
                                target = candidate
                                break
                        if target is not None:
                            idxs.remove(detail.index(target))
                    if target is not None:
                        status = ("denied" if record.get("denied")
                                  else "error" if record.get("error") else "done")
                        target["status"] = status
                        result_preview = record.get("result_preview")
                        if result_preview is not None:
                            target["result_preview"] = str(result_preview)
                        result_chars = record.get("result_chars")
                        if result_chars is not None:
                            target["result_chars"] = result_chars
                        duration_ms = record.get("duration_ms")
                        if duration_ms is not None:
                            target["duration_ms"] = duration_ms
                        error_text = record.get("error")
                        if error_text:
                            target["error"] = error_text
            elif name == "agent_end":
                agent_end_info["duration_ms"] = record.get("duration_ms")
                agent_end_info["usage"] = record.get("usage")
            safe = {k: v for k, v in record.items()
                    if k in {
                        "round", "model", "duration_ms", "content_chars", "tool_calls",
                        "usage", "name", "kind", "args", "error", "code", "message",
                        "result_chars", "result_preview", "denied", "tool_call_id",
                        "attempt", "wait_s", "reason",
                    }}
            _emit("step", event=name, **safe)
            # 增量落盘：tool_start 强制写盘（running 条目 + 其后可能长时间停在审批等待），
            # 其余事件节流
            _persist_partial(force=(name == "tool_start"))

    # 历史压缩：历史总字符数超阈值时用模型把较早消息压成摘要（仅保留最近数轮
    # 原文）；压缩失败回退旧策略（全量截断，不丢消息、不更新摘要）。
    # 续跑轮跳过压缩：检查点消息不参与压缩，且 session["messages"] 需保持原状以便收尾替换占位。
    if not resume and history_service.needs_compress(hist_source):
        comp = None
        try:
            comp = history_service.compress(
                hist_source, summary,
                {"model": data["model"], "base_url": data["base_url"],
                 "api_key": data["api_key"], "protocol": data["protocol"]})
        except Exception:  # noqa: BLE001 —— 压缩失败不影响主对话
            comp = None
        if comp:
            summary = comp["summary"]
            hist_source = comp["keep"]
            session["messages"] = comp["keep"]
            _emit("history_compressed", kept=len(comp["keep"]),
                  summary_chars=len(summary))
    history = [
        {"role": str(m.get("role")), "content": str(m.get("content") or "")}
        for m in hist_source
    ][-_MAX_HISTORY:]
    if summary:
        summary_block = f"# 早期对话摘要\n{summary}"
        data["system_prompt"] = (
            f"{data['system_prompt']}\n\n{summary_block}"
            if data["system_prompt"] else summary_block)

    # ---- 增量落盘（崩溃收窄）：轮开始即把 user 消息写盘，轮中按节流把 assistant
    # 半成品（incomplete 占位）写盘；进程中途被杀/崩溃只丢最后一个节流间隔内的
    # 增量，而不是整轮（含 user 消息）。轮末收尾用完整消息替换 incomplete 占位。
    user_text = text
    if safe_attachments and not resume:
        names = ", ".join(item["name"] for item in safe_attachments)
        # 纯附件（如只发图片）时不留空行，正文与附件标记自然衔接
        user_text = f"{user_text}\n\n[附件：{names}]" if user_text else f"[附件：{names}]"
    if not resume:
        # 普通轮：轮开始即把 user 消息写盘（崩溃收窄到最后一个节流间隔的增量）
        user_msg: dict = {"role": "user", "content": user_text, "ts": _now()}
        if safe_attachments:
            # 附件文件路径落盘：历史回看时渲染图片缩略图（经 /api/local-file 读取）
            user_msg["attach_paths"] = [str(item.get("value") or "") for item in safe_attachments]
        session["messages"] = (list(session["messages"]) + [user_msg])[-_MAX_HISTORY:]
        session["updated_at"] = _now()
        _save_session(aid, session)
    # 续跑轮：user 消息已在会话里；此处只把检查点初始状态落盘
    _persist_ckpt(force=True)

    partial_flush_ts = [0.0]

    def _persist_partial(force: bool = False) -> None:
        """轮中把 assistant 半成品写盘（节流）；失败静默，绝不影响主流程。"""
        now = time.monotonic()
        if not force and now - partial_flush_ts[0] < _PARTIAL_PERSIST_SECONDS:
            return
        partial_text = "".join(streamed_text_parts)
        if not (partial_text or detail or tool_names):
            return
        partial_flush_ts[0] = now
        try:
            work: dict = {"tools": list(tool_names)}
            if detail:
                work["detail"] = detail
            partial = {
                "role": "assistant",
                "content": partial_text,
                "work": work,
                "ts": _now(),
                "incomplete": True,
            }
            msgs = list(session["messages"])
            if msgs and msgs[-1].get("role") == "assistant" and msgs[-1].get("incomplete"):
                msgs[-1] = partial
            else:
                msgs.append(partial)
            session["messages"] = msgs[-_MAX_HISTORY:]
            session["updated_at"] = _now()
            _save_session(aid, session)
        except Exception:  # noqa: BLE001 —— 增量落盘失败不回滚、不打断对话
            pass

    # user_message 随 start 事件广播：跨窗口（如对话区在浮窗、发起方在主窗口/工作流）
    # 收到事件的 JS 实例按需建 live 快照时能还原用户提问，而不是空用户气泡；
    # 续跑轮广播检查点里的原始提问，并带 resumed 标记
    _start_user = user_text
    if resume and resume_ckpt and resume_ckpt["messages"]:
        _start_user = str(resume_ckpt["messages"][0].get("content") or "")
    _emit("start", session_id=sid, user_message=_start_user,
          resumed=bool(resume and resume_ckpt))
    cancelled = False
    # 报错轮标记：非取消类异常（超时 / 模型失败等）先走统一落盘路径保存本轮，
    # 再在保存后冒泡，避免「报错对话记录」在切换菜单 / 重载会话后丢失
    errored = False
    error_code = ""
    error_msg = ""
    # 解析 Agent 绑定的浏览器 profile（未绑定或 profile 不存在时降级为 shared）
    _browser_profile = ""
    try:
        _agent_doc = agent_profile_service.get_agent(aid)
        _bp = str(_agent_doc.get("browser_profile_id", "")).strip()
        if _bp and _bp != "shared" and browser_profile_service.validate_profile_id(_bp):
            _browser_profile = _bp
        elif _bp and _bp != "shared":
            print(f"[bridge] Agent {aid} 绑定的 profile {_bp!r} 不存在，降级为 shared")
    except Exception:
        pass

    try:
        result = agent_service.run_agent(
            data,
            timeout=timeout,
            workflow_id="",
            node_id="",
            agent_id=aid,
            request_id=rid,
            # 浏览器会话并入该 Agent 专属的全局浏览器标签（按 agentId 隔离）：首次调用
            # 浏览器工具时惰性创建，工作区「浏览器」面板可实时看到 Agent 的浏览，跨轮次保留
            # 页面状态；各 Agent 独立页面，互不串扰；绑定 profile 时追加后缀以隔离 cookie
            tab_id=agent_browser_tab(aid, _browser_profile),
            history=history,
            attachments=safe_attachments,
            stream=event_sink is not None,
            event_fn=_on_agent_event if event_sink is not None else None,
            before_tool=_approve_tool,
            cancel_event=cancel_event,
            agent_chat_sink=event_sink,
            resume_messages=(resume_ckpt["messages"] if resume and resume_ckpt else None),
            message_hook=_on_message,
        )
        _flush_deltas(force=True)
    except agent_service.AgentError as e:
        _flush_deltas(force=True)
        if e.code == "NODE_CANCELLED":
            # 用户点「停止」：不当错误冒泡，按已流出的正文收尾（落盘并正常返回）
            cancelled = True
            result = {"content": "", "model": "", "usage": {},
                     "truncated": False, "warnings": ["对话已停止"]}
        else:
            error_code = e.code or "AGENT_CHAT_FAILED"
            error_msg = e.message or str(e)
            # 图片附件 + 模型侧报错时补一句定位提示（模型可能不支持图片输入）
            if has_image_att and "image" in error_msg.lower():
                error_msg = f"{error_msg}（提示：当前模型可能不支持图片输入，可在 设置→AI 模型设置 勾选「支持图片输入」）"
            _emit("error", code=error_code, message=error_msg)
            # 不在此处直接冒泡：先落到下方统一会话落盘路径保存本轮，保存后再 raise
            errored = True
            result = {"content": "", "model": "", "usage": {},
                     "truncated": False, "warnings": [error_msg]}
    finally:
        with _inflight_lock:
            _inflight.pop(rid, None)
        _cleanup_approvals()
        _cleanup_user_inputs()
        _cleanup_interrupts()

    reply = str(result.get("content") or "").strip()
    if not reply:
        reply = "（模型没有返回内容，请重试）"
    if errored:
        # 报错收尾：已流出的正文 + 错误标记落盘；未流出任何正文时只留标记
        partial = "".join(streamed_text_parts).strip()
        reply = f"{partial}\n\n（{error_msg}）" if partial else f"（{error_msg}）"
    elif cancelled:
        # 取消收尾：已流出的正文 + 「（已停止）」标记落盘；未流出任何正文时只留标记
        partial = "".join(streamed_text_parts).strip()
        reply = f"{partial}\n\n（已停止）" if partial else "（已停止）"
        _emit("cancelled", reason="user")

    # 画布语境收尾：建议单检查 / 自动 apply（在会话落盘前执行，自动应用提示并入
    # 助手消息）；取消 / 报错轮不触发自动应用
    canvas_payload: dict | None = None
    if canvas_ctx is not None and not cancelled and not errored:
        canvas_payload = _finalize_canvas_turn(canvas_ctx, canvas_mode)
        if canvas_payload.get("auto_applied"):
            note = "已自动应用本次修改，可在下方撤销。"
            reply = f"{reply}\n\n{note}" if reply else note

    # 工作记录（工具清单 / 总耗时 / 用量）随助手消息落盘，历史回看时渲染折叠摘要
    work_meta: dict = {
        "tools": tool_names,
        "duration_ms": agent_end_info.get("duration_ms"),
        "usage": agent_end_info.get("usage") or {},
    }
    # 过程明细（思考/工具/正文）并入 work_meta；超限时从尾部截断直至合规
    if detail:
        work_meta["detail"] = detail
        while len(json.dumps(work_meta, ensure_ascii=False)) > _WORK_META_MAX_CHARS and len(detail) > 1:
            detail.pop()  # 保留 tools/duration/usage，仅从 detail 尾部截断
    # user 消息已在轮开始落盘（_persist 段）；此处只补 assistant 完整消息，
    # 若增量落盘留下 incomplete 占位则原地替换，避免重复追加
    # 报错轮把 error_code 一并落盘，前端据此渲染「继续」恢复入口（断点续接）
    assistant_msg: dict = {"role": "assistant", "content": reply, "work": work_meta, "ts": _now()}
    if errored:
        assistant_msg["error_code"] = error_code
        assistant_msg["error_message"] = error_msg
    msgs = list(session["messages"])
    if msgs and msgs[-1].get("role") == "assistant" and msgs[-1].get("incomplete"):
        msgs[-1] = assistant_msg
    else:
        msgs.append(assistant_msg)
    # 检查点收尾：正常完成即清除；报错/取消保留本轮 message 状态供「继续」续跑
    if ckpt is not None:
        if errored:
            ckpt["status"] = "error"
            ckpt["error_code"] = error_code
        elif cancelled:
            ckpt["status"] = "cancelled"
        else:
            session["checkpoint"] = None
        if session.get("checkpoint") is not None:
            ckpt["saved_at"] = _now()
            session["checkpoint"] = ckpt
    session["session_id"] = sid
    session["messages"] = msgs[-_MAX_HISTORY:]
    session["summary"] = summary
    session["updated_at"] = _now()
    _save_session(aid, session)

    # 报错轮：本轮已落盘（用户消息 + 错误标记），随后按原语义冒泡，
    # 调用方（RPC / 工作流）仍拿到错误码与消息；不进入记忆沉淀与 done 事件
    if errored:
        raise AgentChatError(error_code, error_msg) from None

    # 记忆自动沉淀（档案开关 auto_memory，缺省开）：轮末用模型把本轮对话中
    # 值得长期记住的信息并入该 Agent 专属记忆；只读模式与「已停止」轮次停用，失败静默跳过
    if not cancelled and bool(profile.get("auto_memory", True)) and not opts["readonly"]:
        try:
            extracted = memory_service.auto_extract(
                aid, text, reply,
                {"model": data["model"], "base_url": data["base_url"],
                 "api_key": data["api_key"], "protocol": data["protocol"]})
            if extracted.get("saved"):
                _emit("memory_updated", scope="agent",
                      chars=int(extracted.get("chars") or 0))
        except Exception:  # noqa: BLE001 —— 沉淀失败绝不影响主对话
            pass

    final = {
        "reply": reply,
        "session_id": sid,
        "readonly": opts["readonly"],
        "model": str(result.get("model") or ""),
        "steps": result.get("steps") or [],
        "usage": result.get("usage") or {},
        "truncated": bool(result.get("truncated")),
        "warnings": result.get("warnings") or [],
        "work": work_meta,
        "user_message": text,
        "cancelled": cancelled,
    }
    # 画布语境段：仅在画布语境启用时携带（草稿会话 / 建议单 / 自动应用结果）
    if canvas_payload is not None:
        final["canvas"] = canvas_payload
    done_keys = ("session_id", "model", "usage", "truncated", "warnings",
                 "work", "user_message")
    if canvas_payload is not None:
        done_keys = done_keys + ("canvas",)
    _emit("done", cancelled=cancelled, **{k: final[k] for k in done_keys})
    return final


# ---------------------------------------------------------------- 排队发送 / 插入发送
def _resolve_session_id(session_id: str, context: dict | None) -> str:
    """与 chat 相同的会话解析：空 sid + 调试上下文 → debug 会话，否则 main。"""
    sid = str(session_id or "").strip()
    if not sid and isinstance(context, dict):
        sid = _debug_session_id(context)
    return _check_session_id(sid)


def _session_key(aid: str, sid: str) -> str:
    return f"{aid}/{sid}"


def _pop_next(session_key: str) -> dict | None:
    with _queue_lock:
        queue = _session_queues.get(session_key)
        if not queue:
            return None
        return queue.popleft()


def _relay_queue(session_key: str, event_sink) -> None:
    """当前轮结束后自动接力队列头部：每项用自己的 request_id 跑 _chat_turn。

    单项失败（已发 error 事件并冒泡为异常）不阻塞后续队列项；busy 标记由
    持有者（chat / enqueue 自动启动线程）在接力完成后统一清理。"""
    while True:
        item = _pop_next(session_key)
        if item is None:
            return
        try:
            _chat_turn(
                item["agent_id"], item["message"], item.get("session_id", ""),
                item.get("options"), item.get("attachments"), item.get("context"),
                item.get("skills"), item.get("context_files"),
                item["request_id"], event_sink)
        except Exception as e:  # noqa: BLE001 —— 队列项之间必须隔离
            print(f"[agent_chat] 排队任务 {item['request_id']} 执行失败："
                  f"{getattr(e, 'message', '') or e}")


def _auto_start_worker(session_key: str, item: dict, event_sink) -> None:
    """enqueue 时会话空闲：后台线程直接执行该任务并接力后续队列。"""
    try:
        _chat_turn(
            item["agent_id"], item["message"], item.get("session_id", ""),
            item.get("options"), item.get("attachments"), item.get("context"),
            item.get("skills"), item.get("context_files"),
            item["request_id"], event_sink)
        _relay_queue(session_key, event_sink)
    except Exception as e:  # noqa: BLE001 —— 后台线程不外抛，失败已发 error 事件
        print(f"[agent_chat] 排队任务 {item['request_id']} 执行失败："
              f"{getattr(e, 'message', '') or e}")
    finally:
        with _queue_lock:
            _busy_sessions.pop(session_key, None)


def chat(agent_id: str, message: str, session_id: str = "",
         options: dict | None = None, attachments: list | None = None,
         context: dict | None = None, skills: list | None = None,
         context_files: list | None = None, request_id: str = "",
         event_sink=None, cancel_event: threading.Event | None = None) -> dict:
    """执行一轮全局 Agent 对话（会话级串行门 + 队列自动接力）。

    同一会话已有运行中任务时抛 AGENT_CHAT_SESSION_BUSY：并发发送请改用
    enqueue()（排队 / front=True 插队），终止请用 cancel()。
    本轮正常结束（含用户取消收尾）后自动接力该会话队列头部——
    「终止并插入发送」即 cancel() + enqueue(front=True) 的组合；
    报错轮（异常冒泡）不接力，队列挂起等待下次 chat/enqueue 触发。"""
    aid = agent_profile_service._check_id(agent_id)
    sid = _resolve_session_id(session_id, context)
    key = _session_key(aid, sid)
    rid = str(request_id or uuid.uuid4().hex)
    with _queue_lock:
        if key in _busy_sessions:
            raise AgentChatError(
                "AGENT_CHAT_SESSION_BUSY",
                "该会话正在运行（或有排队任务未开始）；"
                "请改用 agent.chat.enqueue 排队发送，或先 agent.chat.cancel 停止当前运行")
        _busy_sessions[key] = rid
    try:
        result = _chat_turn(agent_id, message, session_id, options, attachments,
                            context, skills, context_files, rid, event_sink,
                            cancel_event=cancel_event)
        _relay_queue(key, event_sink)
        return result
    finally:
        with _queue_lock:
            _busy_sessions.pop(key, None)


def resume(agent_id: str, session_id: str = "", request_id: str = "",
           event_sink=None) -> dict:
    """从会话检查点续跑上一轮（「继续」入口）：不新增用户消息，接上本轮未完成的工具调用。

    会话无检查点时退化为普通续写轮（兜底提示词），旧会话 / 早期报错轮仍可继续。
    与 chat() 共用会话串行门；正常结束后接力该会话队列。"""
    aid = agent_profile_service._check_id(agent_id)
    sid = _check_session_id(session_id or _MAIN_SESSION)
    key = _session_key(aid, sid)
    rid = str(request_id or uuid.uuid4().hex)
    with _queue_lock:
        if key in _busy_sessions:
            raise AgentChatError(
                "AGENT_CHAT_SESSION_BUSY",
                "该会话正在运行（或有排队任务未开始）；请先 agent.chat.cancel 停止当前运行")
        _busy_sessions[key] = rid
    try:
        result = _chat_turn(aid, "", session_id, None, None, None, None, None,
                            rid, event_sink, resume=True)
        _relay_queue(key, event_sink)
        return result
    finally:
        with _queue_lock:
            _busy_sessions.pop(key, None)


def enqueue(agent_id: str, message: str, session_id: str = "",
            options: dict | None = None, attachments: list | None = None,
            context: dict | None = None, skills: list | None = None,
            context_files: list | None = None, request_id: str = "",
            front: bool = False, event_sink=None) -> dict:
    """把一条对话排进会话发送队列；立即返回，不等待执行。

    front=True 插到队头（配合 cancel 当前运行 = 「终止并插入发送」）；
    会话空闲时任务自动启动（后台线程执行并继续接力队列）。
    入队前完成与 chat 相同的前置校验（空消息 / 超长 / 选项 / 附件），
    避免坏任务占着队列位置才在执行时报错。"""
    aid = agent_profile_service._check_id(agent_id)
    text = str(message or "").strip()
    opts = _normalize_options(options)
    safe_attachments = _prepare_attachments(attachments)
    if not text and not safe_attachments:
        raise AgentChatError("AGENT_CHAT_MESSAGE_EMPTY", "请输入消息或附加文件")
    # 单条消息字符上限按模型 max_input_tokens 动态推导（与 _chat_turn 同源；未配置回退 8000）
    profile = agent_profile_service.resolve(aid)
    _model_id = str(opts.get("model") or "") or str(profile.get("model_override") or "")
    _model_cfg = llm_service.get_model_config(_model_id) if _model_id else profile
    _limit = llm_service.message_char_limit(
        _model_cfg.get("max_input_tokens", profile.get("max_input_tokens") or 0))
    if len(text) > _limit:
        raise AgentChatError(
            "AGENT_CHAT_MESSAGE_TOO_LONG", f"消息过长（上限 {_limit} 字符）")
    sid = _resolve_session_id(session_id, context)
    key = _session_key(aid, sid)
    rid = str(request_id or uuid.uuid4().hex)
    item = {
        "request_id": rid, "agent_id": aid, "message": text, "session_id": sid,
        "options": opts, "attachments": safe_attachments, "context": context,
        "skills": skills, "context_files": context_files, "enqueued_at": _now(),
    }
    with _queue_lock:
        if key in _busy_sessions:
            queue = _session_queues.setdefault(key, deque())
            if front:
                queue.appendleft(item)
            else:
                queue.append(item)
            auto_started = False
            position = 1 if front else len(queue)
        else:
            _busy_sessions[key] = rid
            auto_started = True
            position = 1
    if auto_started:
        thread = threading.Thread(
            target=_auto_start_worker, args=(key, item, event_sink),
            daemon=True, name=f"agent-chat-{aid[:8]}-enqueue")
        thread.start()
    return {"queued": True, "request_id": rid, "position": position,
            "auto_started": auto_started, "session_id": sid}


def queue_list(agent_id: str, session_id: str = "",
               context: dict | None = None) -> dict:
    """列出该会话的排队任务（含当前运行中的 request_id；队列项只给预览摘要）。"""
    aid = agent_profile_service._check_id(agent_id)
    sid = _resolve_session_id(session_id, context)
    key = _session_key(aid, sid)
    with _queue_lock:
        items = [
            {"request_id": it["request_id"], "preview": str(it.get("message") or "")[:80],
             "enqueued_at": str(it.get("enqueued_at") or "")}
            for it in (_session_queues.get(key) or [])
        ]
        running = _busy_sessions.get(key, "")
    return {"session_id": sid, "running_request_id": running, "queue": items}


def queue_remove(agent_id: str, request_id: str, session_id: str = "",
                 context: dict | None = None) -> dict:
    """移除一个尚未开始的排队任务；运行中的请求请用 cancel()。"""
    aid = agent_profile_service._check_id(agent_id)
    sid = _resolve_session_id(session_id, context)
    key = _session_key(aid, sid)
    rid = str(request_id or "").strip()
    if not rid:
        raise AgentChatError("AGENT_CHAT_QUEUE_NOT_FOUND", "缺少请求 ID")
    with _queue_lock:
        queue = _session_queues.get(key)
        removed = False
        if queue:
            kept = [it for it in queue if it["request_id"] != rid]
            if len(kept) != len(queue):
                _session_queues[key] = deque(kept)
                removed = True
        if not removed:
            raise AgentChatError(
                "AGENT_CHAT_QUEUE_NOT_FOUND",
                f"排队任务不存在或已开始执行（运行中的请用 agent.chat.cancel 停止）：{rid}")
    return {"ok": True, "request_id": rid}
