"""全局 Agent 记忆：全局共享 + 单 Agent 专属两级文本记忆。

存储 config/agent_memory.json（原子写，与 knowledge_bases.json 同模式）：
  {
    "global": {"text": "……所有 Agent 共享的记忆……"},
    "agents": {"<agent_id>": {"text": "……该 Agent 专属记忆……"}}
  }

读路径：compose_block(agent_id) 拼注入段（# 全局记忆 / # 本 Agent 记忆），
由 agent_chat_service 追加进系统提示词，每级超 _INJECT_LIMIT 截断。
写路径：
  - 用户在工作台设置「Agent 记忆」页签编辑（memory.save RPC）；
  - Agent 通过 builtin:save_memory 工具整体覆盖（scope=global|agent，手动模式走审批）。
Agent 删除时调用 delete_agent 清理专属条目，避免悬挂引用。
"""
from __future__ import annotations

import json
import os
import re
import tempfile
from pathlib import Path

from . import llm_service

_PROJECT_ROOT = Path(__file__).resolve().parent.parent

# 注入系统提示词时，每级记忆的字符上限（超出截断，防提示词膨胀）
_INJECT_LIMIT = 8000
# 单次保存（用户或 save_memory 工具）的总文本上限
_SAVE_LIMIT = 16000

_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,96}$")


class MemoryError(Exception):
    def __init__(self, code: str, message: str = ""):
        self.code = code
        self.message = message
        super().__init__(f"{code}: {message}")


def set_root(root) -> None:
    """覆写项目根（测试用临时目录）。"""
    global _PROJECT_ROOT
    _PROJECT_ROOT = Path(root)


def _config_path() -> Path:
    return _PROJECT_ROOT / "config" / "agent_memory.json"


def _load() -> dict:
    try:
        data = json.loads(_config_path().read_text(encoding="utf-8"))
    except (FileNotFoundError, json.JSONDecodeError, OSError):
        data = {}
    if not isinstance(data, dict):
        data = {}
    global_item = data.get("global")
    global_text = str(global_item.get("text") or "") if isinstance(global_item, dict) else str(global_item or "")
    agents = data.get("agents")
    agent_items: dict = {}
    if isinstance(agents, dict):
        for key, value in agents.items():
            text = str(value.get("text") or "") if isinstance(value, dict) else str(value or "")
            if text:
                agent_items[str(key)] = {"text": text}
    return {"global": {"text": global_text}, "agents": agent_items}


def _save(doc: dict) -> None:
    path = _config_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), prefix=".agent_memory_")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(doc, fh, ensure_ascii=False, indent=4)
        os.replace(tmp, path)
    except Exception:
        if os.path.exists(tmp):
            os.remove(tmp)
        raise


def get_texts(agent_id: str = "") -> dict:
    """两级记忆全文（供设置页编辑与 memory.get RPC）。"""
    doc = _load()
    return {
        "agent_id": str(agent_id or "").strip(),
        "global": str(doc["global"]["text"]),
        "agent": str(doc["agents"].get(str(agent_id or "").strip(), {}).get("text") or ""),
    }


def save_text(scope: str, agent_id: str, text: str) -> dict:
    """整体覆盖一级记忆；返回保存后的条目。"""
    scope_key = str(scope or "").strip()
    if scope_key not in ("global", "agent"):
        raise MemoryError("MEMORY_SCOPE_INVALID", "scope 必须是 global 或 agent")
    aid = str(agent_id or "").strip()
    body = str(text or "")
    if len(body) > _SAVE_LIMIT:
        raise MemoryError(
            "MEMORY_TOO_LONG", f"记忆过长（上限 {_SAVE_LIMIT} 字符，当前 {len(body)}）")
    doc = _load()
    if scope_key == "global":
        doc["global"] = {"text": body}
    else:
        if not aid:
            raise MemoryError("MEMORY_AGENT_REQUIRED", "保存 Agent 专属记忆需要提供 agent_id")
        if not _ID_RE.match(aid):
            raise MemoryError("MEMORY_AGENT_INVALID", f"非法 Agent ID：{aid!r}")
        doc["agents"][aid] = {"text": body}
    _save(doc)
    return {"scope": scope_key, "agent_id": aid, "text": body, "chars": len(body)}


def delete_agent(agent_id: str) -> None:
    """Agent 删除时清理其专属记忆（全局共享记忆保留）。"""
    aid = str(agent_id or "").strip()
    if not aid:
        return
    doc = _load()
    if doc["agents"].pop(aid, None) is not None:
        _save(doc)


# 自动沉淀：单轮对话输入/输出的截取长度（防提示词膨胀）
_AUTO_USER_CHARS = 1500
_AUTO_ASSISTANT_CHARS = 3000
# 自动沉淀后专属记忆的字符上限（低于用户手动保存的 16000，控制注入体积）
_AUTO_MEMORY_LIMIT = 3000


def auto_extract(agent_id: str, user_text: str, assistant_text: str,
                 model_cfg: dict | None = None) -> dict:
    """轮末自动沉淀：把本轮对话中值得长期记住的信息并入该 Agent 专属记忆。

    模型判定无值得沉淀内容（输出 NONE / 空）时不写入；模型不可用时
    返回 saved=False（不抛错，调用方无需再包 try）。返回 {"saved","chars","reason"}。"""
    aid = str(agent_id or "").strip()
    if not _ID_RE.match(aid):
        raise MemoryError("MEMORY_AGENT_INVALID", f"非法 Agent ID：{aid!r}")
    cfg = model_cfg or {}
    if not str(cfg.get("model") or "") or not str(cfg.get("base_url") or ""):
        return {"saved": False, "chars": 0, "reason": "model_unavailable"}
    existing = str(get_texts(aid).get("agent") or "").strip()
    system = (
        "你是 Agent 的长期记忆管家。给定该 Agent 已有的专属记忆与一轮新对话，"
        "判断其中哪些信息值得长期记住（用户偏好、项目背景、重要决定、待办事项、"
        "命名约定等），把新信息合并进已有记忆，输出更新后的完整记忆文本："
        f"每条一行、合并重复、删除一次性内容、总长不超过 {_AUTO_MEMORY_LIMIT} 字符。"
        "若这轮对话没有值得沉淀的内容，只输出 NONE。"
    )
    prompt = (
        f"[已有记忆]\n{existing or '（无）'}\n\n"
        f"[本轮对话]\n"
        f"用户：{str(user_text or '').strip()[:_AUTO_USER_CHARS]}\n"
        f"助手：{str(assistant_text or '').strip()[:_AUTO_ASSISTANT_CHARS]}"
    )
    from . import llm_service
    try:
        result = llm_service.chat(
            prompt, system_prompt=system,
            model=str(cfg.get("model") or ""),
            base_url=str(cfg.get("base_url") or ""),
            api_key=str(cfg.get("api_key") or ""),
            temperature=0.2,
            max_tokens=1200,
            protocol=str(cfg.get("protocol") or "chat_completions"),
            timeout=30.0,
        )
    except Exception as e:  # noqa: BLE001 —— 沉淀失败静默跳过，不影响主对话
        return {"saved": False, "chars": 0, "reason": f"llm_error: {e}"}
    body = str(result.get("content") or "").strip()
    if not body or body.upper() in ("NONE", "无"):
        return {"saved": False, "chars": 0, "reason": "nothing_to_save"}
    if len(body) > _SAVE_LIMIT:
        body = body[:_SAVE_LIMIT]
    save_text("agent", aid, body)
    return {"saved": True, "chars": len(body), "reason": ""}


def compose_block(agent_id: str) -> str:
    """拼注入系统提示词的记忆段；两级都为空时返回空串。"""
    doc = _load()
    parts: list[str] = []
    global_text = str(doc["global"]["text"]).strip()
    agent_text = str(doc["agents"].get(str(agent_id or "").strip(), {}).get("text") or "").strip()
    if global_text:
        if len(global_text) > _INJECT_LIMIT:
            global_text = global_text[:_INJECT_LIMIT] + "\n（全局记忆过长，已截断）"
        parts.append(
            "# 全局记忆\n以下是所有 Agent 共享的长期记忆（用户维护或 Agent 沉淀），"
            "仅当与当前任务相关时使用；与当前对话冲突时以当前对话为准：\n" + global_text)
    if agent_text:
        if len(agent_text) > _INJECT_LIMIT:
            agent_text = agent_text[:_INJECT_LIMIT] + "\n（Agent 记忆过长，已截断）"
        parts.append(
            "# 本 Agent 记忆\n以下是该 Agent 专属的长期记忆，仅当与当前任务相关时使用：\n"
            + agent_text)
    return "\n\n".join(parts)
