"""全局 Agent 定义库：data/agents/<id>.json 的 CRUD、引用统计与运行时解析。

与「画布 Agent」（workflow_agent_service，只操作画布草稿）和「工作流 Agent 节点」
（节点内执行一次任务）不同，全局 Agent 是可在顶部「Agent」菜单管理、拥有独立
持久会话与调试入口的可复用定义。

数据模型（version 1）：
  {
    "version": 1,
    "revision": 1,
    "id": "<uuid4 hex>",
    "name": "未命名 Agent",
    "description": "",
    "system_prompt": "",
    "temperature": 0.7,
    "max_tokens": 65536,
    "max_input_tokens": 456704,
    "reasoning_effort": "",
    "model_override": "",
    "mode": "manual",
    "max_steps": 20,
    "timeout": 60,
    "tools": ["builtin:read_file", ...],
    "tool_params": {},
    "knowledge": [],
    "knowledge_bases": [],
    "skills": [],
    "workspace": "",
    "workflow_id": "",
    "created_at": "<ISO8601>",
    "updated_at": "<ISO8601>"
  }

约定：
  - Agent 定义不保存 model / base_url / api_key：运行时统一读 llm_service.get_config()，
    避免每个 Agent 各存一份模型配置与密钥；
  - 工作流 Agent 节点只保存 agent_id 引用与节点任务提示词，运行时由 resolve()
    把定义配置与节点 prompt 合并；
  - 目录取 workflow_service.project_root()，测试可用 workflow_service.set_root 隔离；
  - revision 每次保存 +1，保存可携带 expected_revision 做乐观并发校验。

错误码：AGENT_NOT_FOUND / AGENT_BAD_ID / AGENT_INVALID / AGENT_CONFLICT /
AGENT_WORKFLOW_NOT_FOUND
"""
from __future__ import annotations

import copy
import json
import os
import re
import shutil
import tempfile
import uuid
from datetime import datetime, timezone
from pathlib import Path

from . import llm_service, node_schema, workflow_service

_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
# 分组注册表（方案 B）：data/agents/_groups.json，与 <id>.json 同目录；文件名需显式跳过
_GROUPS_FILENAME = "_groups.json"
_DEFAULT_NAME = "未命名 Agent"
_DEFAULT_TEMPERATURE = 0.7
_DEFAULT_MAX_TOKENS = 65536
_DEFAULT_MAX_INPUT_TOKENS = 456704
_DEFAULT_MAX_STEPS = 50
_DEFAULT_TIMEOUT = 600.0


class AgentProfileError(Exception):
    def __init__(self, code: str, message: str = ""):
        self.code = code
        self.message = message
        super().__init__(f"{code}: {message}")


# ---------------------------------------------------------------- 路径与工具
def agents_dir() -> Path:
    """Agent 定义目录：<项目根>/data/agents。"""
    return workflow_service.project_root() / "data" / "agents"


def sessions_dir(agent_id: str = "") -> Path:
    """Agent 会话目录：data/agents/sessions/<agent_id>（全局聊天与调试会话共用）。"""
    root = agents_dir() / "sessions"
    if agent_id:
        return root / _check_id(agent_id)
    return root


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="microseconds")


def _check_id(aid) -> str:
    text = str(aid or "").strip()
    if not _ID_RE.match(text):
        raise AgentProfileError("AGENT_BAD_ID", f"非法 Agent ID：{aid!r}")
    return text


def _path_for(aid) -> Path:
    return agents_dir() / f"{_check_id(aid)}.json"


def _atomic_write_json(path: Path, obj) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), prefix=".agent_")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(obj, f, ensure_ascii=False, indent=2)
        os.replace(tmp, path)
    except Exception:
        if os.path.exists(tmp):
            try:
                os.remove(tmp)
            except OSError:
                pass
        raise


# ---------------------------------------------------------------- 字段规整
def _str(value, default: str = "") -> str:
    return str(value).strip() if value is not None else default


def _str_list(value) -> list:
    if isinstance(value, str):
        value = [value]
    if not isinstance(value, list):
        return []
    out: list = []
    seen: set = set()
    for item in value:
        key = _str(item)
        if not key or key in seen:
            continue
        seen.add(key)
        out.append(key)
    return out


def _tool_params(value) -> dict:
    """工具默认参数：{token: {字段: 值}}，空值视为未配置。"""
    if not isinstance(value, dict):
        return {}
    out: dict = {}
    for key, args in value.items():
        token = _str(key)
        if not token or not isinstance(args, dict):
            continue
        clean = {str(k): v for k, v in args.items()
                 if _str(k) and v not in (None, "")}
        if clean:
            out[token] = clean
    return out


def _optional_float(value):
    if value in (None, ""):
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def _optional_int(value):
    if value in (None, ""):
        return None
    try:
        return int(float(value))
    except (TypeError, ValueError):
        return None


_VALID_MODES = ("manual", "auto", "full")


def _mode(value) -> str:
    """执行策略：manual（手动审批，默认）/ auto（自动审批）/ full（自动执行）；非法值回退 manual。"""
    text = _str(value).lower()
    return text if text in _VALID_MODES else "manual"


def _revision_of(doc: dict) -> int:
    try:
        value = int(doc.get("revision") or 1)
    except (TypeError, ValueError):
        value = 1
    return max(1, value)


def _normalize(patch) -> dict:
    """校验并收敛 Agent 字段；缺失字段使用 Agent 节点默认值。"""
    if not isinstance(patch, dict):
        raise AgentProfileError("AGENT_INVALID", "Agent 定义必须是对象")
    # 草稿里可能带着 prompt（节点数据直接回传）与模型密钥，统一丢弃
    defaults = node_schema.default_data("agent")
    temperature = _optional_float(patch.get("temperature"))
    temperature = (_DEFAULT_TEMPERATURE if temperature is None
                   else max(0.0, min(2.0, temperature)))
    max_tokens = _optional_int(patch.get("max_tokens"))
    max_input_tokens = _optional_int(patch.get("max_input_tokens"))
    max_steps = _optional_int(patch.get("max_steps"))
    timeout = _optional_float(patch.get("timeout"))
    return {
        "name": _str(patch.get("name")) or _DEFAULT_NAME,
        "description": _str(patch.get("description")),
        "system_prompt": str(patch.get("system_prompt") or ""),
        "temperature": temperature,
        "max_tokens": (max(1, max_tokens) if max_tokens is not None
                       else _DEFAULT_MAX_TOKENS),
        "max_input_tokens": (max(0, max_input_tokens) if max_input_tokens is not None
                             else _DEFAULT_MAX_INPUT_TOKENS),
        "reasoning_effort": _str(patch.get("reasoning_effort")),
        "model_override": _str(patch.get("model_override")),
        "mode": _mode(patch.get("mode")),
        # 记忆自动沉淀开关：每轮对话结束后自动把值得记住的信息并入专属记忆
        "auto_memory": bool(patch.get("auto_memory", True)),
        "max_steps": (max(1, max_steps) if max_steps is not None else _DEFAULT_MAX_STEPS),
        "timeout": (max(1.0, timeout) if timeout is not None else _DEFAULT_TIMEOUT),
        "tools": _str_list(patch.get("tools", defaults.get("tools"))),
        "tool_params": _tool_params(patch.get("tool_params")),
        "knowledge": _str_list(patch.get("knowledge")),
        "knowledge_bases": _str_list(patch.get("knowledge_bases")),
        "skills": _str_list(patch.get("skills")),
        "workspace": _str(patch.get("workspace")),
        # 浏览器 profile 隔离：缺省 "" 表示 shared（共享 profile）
        "browser_profile_id": _str(patch.get("browser_profile_id")),
        # 分组归属："" = 未分组；否则为分组注册表里某组的 id
        "folder_id": _str(patch.get("folder_id")),
        # 工作流绑定："" = 未绑定；否则为 data/workflows 中某工作流的 id（单绑定）
        "workflow_id": _str(patch.get("workflow_id")),
    }


def _load(path: Path) -> dict:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        raise AgentProfileError("AGENT_NOT_FOUND", f"Agent 不存在：{path.stem}")
    except (OSError, json.JSONDecodeError) as e:
        raise AgentProfileError("AGENT_INVALID", f"Agent 文件损坏：{e}") from None
    if not isinstance(data, dict):
        raise AgentProfileError("AGENT_INVALID", f"Agent {path.stem} 数据格式非法")
    data["id"] = path.stem
    data["revision"] = _revision_of(data)
    return data


# ---------------------------------------------------------------- 引用统计
def _check_workflow_binding(doc: dict) -> None:
    """保存前校验工作流绑定：非空 workflow_id 必须真实存在，不落脏引用。"""
    wid = _str(doc.get("workflow_id"))
    if not wid:
        return
    try:
        workflow_service.get_workflow(wid)
    except workflow_service.WorkflowError:
        raise AgentProfileError(
            "AGENT_WORKFLOW_NOT_FOUND", "绑定的工作流不存在或已删除") from None


def _reference_map() -> dict:
    """扫描 data/workflows/*.json，统计每个 Agent 被哪些工作流节点引用。"""
    refs: dict[str, list] = {}
    folder = workflow_service.workflows_dir()
    if not folder.is_dir():
        return refs
    for path in folder.glob("*.json"):
        if not _ID_RE.match(path.stem):
            continue
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        if not isinstance(data, dict):
            continue
        nodes = data.get("nodes")
        if not isinstance(nodes, list):
            continue
        for node in nodes:
            if not isinstance(node, dict) or node.get("type") != "agent":
                continue
            node_data = node.get("data") if isinstance(node.get("data"), dict) else {}
            aid = _str(node_data.get("agent_id"))
            if not aid:
                continue
            refs.setdefault(aid, []).append({
                "workflow_id": path.stem,
                "workflow_name": _str(data.get("name")) or "未命名工作流",
                "node_id": str(node.get("id") or ""),
            })
    return refs


def usage(agent_id: str) -> dict:
    """返回 Agent 的引用情况：工作流数 / 节点数 / 明细列表。"""
    aid = _check_id(agent_id)
    refs = _reference_map().get(aid, [])
    return {
        "workflow_count": len({r["workflow_id"] for r in refs}),
        "node_count": len(refs),
        "references": refs,
    }


# ---------------------------------------------------------------- CRUD
def list_agents() -> list:
    """返回 Agent 摘要列表（按更新时间倒序，损坏文件跳过）。"""
    folder = agents_dir()
    if not folder.is_dir():
        return []
    refs = _reference_map()
    out: list = []
    for path in folder.glob("*.json"):
        if path.name == _GROUPS_FILENAME:
            continue
        if not _ID_RE.match(path.stem):
            continue
        try:
            doc = _load(path)
        except AgentProfileError:
            continue
        out.append({
            "id": path.stem,
            "name": _str(doc.get("name")) or _DEFAULT_NAME,
            "description": _str(doc.get("description")),
            "revision": _revision_of(doc),
            "tool_count": len(_str_list(doc.get("tools"))),
            "skill_count": len(_str_list(doc.get("skills"))),
            "knowledge_count": len(_str_list(doc.get("knowledge_bases"))) + len(
                _str_list(doc.get("knowledge"))),
            "usage_count": len(refs.get(path.stem, [])),
            "folder_id": _str(doc.get("folder_id")),
            "workflow_id": _str(doc.get("workflow_id")),
            "updated_at": _str(doc.get("updated_at")),
        })
    out.sort(key=lambda item: item["updated_at"], reverse=True)
    return out


def get_agent(agent_id: str) -> dict:
    aid = _check_id(agent_id)
    return _load(_path_for(aid))


def create_agent(name: str = "") -> dict:
    """新建 Agent 定义：uuid 文件名，默认工具与 Agent 节点一致。"""
    aid = uuid.uuid4().hex
    now = _now()
    doc = {
        "version": 1,
        "revision": 1,
        "id": aid,
        **_normalize({"name": _str(name) or _DEFAULT_NAME}),
        "created_at": now,
        "updated_at": now,
    }
    _atomic_write_json(_path_for(aid), doc)
    return doc


def save_agent(patch, expected_revision=None) -> dict:
    """保存 Agent 定义：必须已存在；revision 冲突时抛 AGENT_CONFLICT。"""
    if not isinstance(patch, dict):
        raise AgentProfileError("AGENT_INVALID", "Agent 定义必须是对象")
    aid = _check_id(patch.get("id"))
    existing = get_agent(aid)
    current = _revision_of(existing)
    if expected_revision is not None:
        try:
            expected = int(expected_revision)
        except (TypeError, ValueError):
            raise AgentProfileError("AGENT_CONFLICT", "缺少当前 Agent 版本号") from None
        if expected != current:
            raise AgentProfileError(
                "AGENT_CONFLICT", "Agent 已被其他窗口修改，请刷新后重试")
    doc = {
        "version": 1,
        "revision": current + 1,
        "id": aid,
        **_normalize(patch),
        "created_at": _str(existing.get("created_at")) or _now(),
        "updated_at": _now(),
    }
    _check_workflow_binding(doc)
    _atomic_write_json(_path_for(aid), doc)
    return doc


def delete_agent(agent_id: str) -> dict:
    """删除定义文件，并尽力清理该 Agent 的会话目录。"""
    aid = _check_id(agent_id)
    path = _path_for(aid)
    if not path.is_file():
        raise AgentProfileError("AGENT_NOT_FOUND", f"Agent 不存在：{aid}")
    path.unlink()
    # 全局 Agent 聊天的 browser_screenshot 归档在 data/agents/screenshots/<aid>，一并清理
    shutil.rmtree(agents_dir() / "screenshots" / aid, ignore_errors=True)
    folder = sessions_dir(aid)
    if folder.is_dir():
        for item in folder.glob("*.json"):
            try:
                item.unlink()
            except OSError:
                pass
        try:
            folder.rmdir()
        except OSError:
            pass
    return {"ok": True, "id": aid}


def duplicate_agent(agent_id: str, name: str = "") -> dict:
    """复制 Agent 定义（新 ID、revision 从 1 开始，不复制会话）。"""
    source = get_agent(agent_id)
    aid = uuid.uuid4().hex
    now = _now()
    doc = copy.deepcopy(source)
    doc.update({
        "id": aid,
        "revision": 1,
        **_normalize(source),
        "name": _str(name) or f"{_str(source.get('name')) or _DEFAULT_NAME} 副本",
        "created_at": now,
        "updated_at": now,
    })
    _atomic_write_json(_path_for(aid), doc)
    return doc


# ---------------------------------------------------------------- 分组（方案 B）
def _groups_path() -> Path:
    return agents_dir() / _GROUPS_FILENAME


def _load_groups() -> list:
    path = _groups_path()
    if not path.is_file():
        return []
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return []
    if not isinstance(data, list):
        return []
    out = []
    for g in data:
        if not isinstance(g, dict):
            continue
        gid = _str(g.get("id"))
        if not gid:
            continue
        out.append({
            "id": gid,
            "name": _str(g.get("name")) or "未命名分组",
            "color": _str(g.get("color")),
            "order": _optional_int(g.get("order")) or 0,
        })
    out.sort(key=lambda item: (item["order"], item["id"]))
    return out


def _save_groups(groups: list) -> None:
    _atomic_write_json(_groups_path(), groups)


def _find_group(gid: str) -> dict:
    target = _check_id(gid)
    for g in _load_groups():
        if g["id"] == target:
            return g
    raise AgentProfileError("AGENT_GROUP_NOT_FOUND", f"分组不存在：{gid}")


def list_groups() -> list:
    """返回分组列表（按 order 升序），并带出每组当前 Agent 数量。"""
    counts: dict = {}
    for item in list_agents():
        fid = _str(item.get("folder_id"))
        if fid:
            counts[fid] = counts.get(fid, 0) + 1
    groups = _load_groups()
    for g in groups:
        g["count"] = counts.get(g["id"], 0)
    return groups


def create_group(name: str, color: str = "") -> dict:
    gid = uuid.uuid4().hex
    order = max((g["order"] for g in _load_groups()), default=0) + 1
    group = {"id": gid, "name": _str(name) or "未命名分组",
             "color": _str(color), "order": order}
    groups = _load_groups()
    groups.append(group)
    _save_groups(groups)
    group["count"] = 0
    return group


def _mutate_group(gid: str, **fields) -> dict:
    groups = _load_groups()
    target = _check_id(gid)
    found = False
    for g in groups:
        if g["id"] == target:
            for k, v in fields.items():
                g[k] = v
            found = True
            break
    if not found:
        raise AgentProfileError("AGENT_GROUP_NOT_FOUND", f"分组不存在：{gid}")
    _save_groups(groups)
    return next(g for g in groups if g["id"] == target)


def rename_group(gid: str, name: str) -> dict:
    return _mutate_group(gid, name=_str(name) or "未命名分组")


def set_group_color(gid: str, color: str = "") -> dict:
    return _mutate_group(gid, color=_str(color))


def reorder_groups(ordered_ids: list) -> list:
    """按给定 id 顺序重排；未列出的分组按原 order 追加在后。"""
    groups = _load_groups()
    id_order = [str(x) for x in (ordered_ids or [])]
    pos = {gid: i for i, gid in enumerate(id_order)}
    for i, g in enumerate(groups):
        p = pos.get(g["id"])
        g["order"] = p if p is not None else (len(id_order) + i)
    groups.sort(key=lambda item: item["order"])
    _save_groups(groups)
    return groups


def delete_group(gid: str) -> dict:
    """删除分组：从注册表移除，并把该组下所有 Agent 的 folder_id 置空（不删 Agent）。"""
    _find_group(gid)  # 校验存在
    target = _check_id(gid)
    groups = [g for g in _load_groups() if g["id"] != target]
    _save_groups(groups)
    cleared = 0
    folder = agents_dir()
    if folder.is_dir():
        for path in folder.glob("*.json"):
            if path.name == _GROUPS_FILENAME or not _ID_RE.match(path.stem):
                continue
            try:
                doc = _load(path)
            except AgentProfileError:
                continue
            if _str(doc.get("folder_id")) == target:
                doc["folder_id"] = ""
                doc["revision"] = _revision_of(doc) + 1
                doc["updated_at"] = _now()
                _atomic_write_json(path, doc)
                cleared += 1
    return {"ok": True, "id": target, "cleared": cleared}


# ---------------------------------------------------------------- 运行时解析
def resolve(agent_id: str) -> dict:
    """返回 Agent 节点的运行时配置：定义字段 + 全局模型配置。

    节点自己的 prompt 由调用方补充；这里不返回 prompt，避免覆盖节点任务。
    档案级 model_override（模型条目 ID）非空时，用该条目替换全局默认模型，
    使思考等级等参数跟随所选模型而非全局激活模型。
    """
    doc = get_agent(agent_id)
    cfg = llm_service.get_config()
    data = _normalize(doc)
    # 档案级模型覆盖：若指定了 model_override，优先用该条目的配置
    override_id = _str(data.get("model_override"))
    if override_id:
        try:
            cfg = llm_service.get_model_config(override_id)
        except Exception:
            cfg = llm_service.get_config()
    data.update({
        "model": _str(cfg.get("model")),
        "base_url": _str(cfg.get("base_url")),
        "api_key": _str(cfg.get("api_key")),
        "protocol": _str(cfg.get("protocol")) or "chat_completions",
        # 视觉能力跟随所选模型条目（未勾选 = 不支持图片输入）
        "vision": bool(cfg.get("vision")),
        "model_display": (_str(cfg.get("display_name"))
                          or _str(cfg.get("model_display"))
                          or _str(cfg.get("model"))),
        "agent_id": _check_id(agent_id),
        "agent_revision": _revision_of(doc),
        # 浏览器 profile 隔离：缺省 "" 表示 shared（共享 profile），
        # 供 agent_chat_service / workflow_service 运行时选择对应浏览器 profile
        "browser_profile_id": _str(data.get("browser_profile_id")),
    })
    # Agent 仍使用内置默认输出上限（旧档案 4096 / 当前 65536）时跟随当前模型；
    # 用户在 Agent 高级设置中显式改过的其他值优先。
    try:
        agent_max_tokens = int(data.get("max_tokens") or 0)
        if agent_max_tokens in (4096, _DEFAULT_MAX_TOKENS) and int(cfg.get("max_tokens") or 0) > 0:
            data["max_tokens"] = int(cfg["max_tokens"])
    except (TypeError, ValueError):
        pass
    # 输入上限仍为档案内置默认值时跟随当前模型；显式调整（包括 0）优先。
    try:
        if int(data.get("max_input_tokens") or 0) == _DEFAULT_MAX_INPUT_TOKENS:
            data["max_input_tokens"] = int(cfg.get("max_input_tokens") or 0)
    except (TypeError, ValueError):
        data["max_input_tokens"] = int(cfg.get("max_input_tokens") or 0)
    if not _str(data.get("reasoning_effort")):
        data["reasoning_effort"] = _str(cfg.get("reasoning_effort"))
    return data
