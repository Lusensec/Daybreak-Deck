"""工作流存储 service：data/workflows/<uuid>.json 的 CRUD 与图校验。

数据模型（version 1）：
  {
    "version": 1,
    "revision": 1,
    "id": "<uuid4 hex>",
    "name": "工作流名称",
    "nodes": [{"id", "type", "x", "y", "data"}],
    "edges": [{"id", "source", "target"}],
    "variables": [{"name", "type", "value", "description"}],
    "viewport": {"x", "y", "zoom"},
    "created_at": "<ISO8601>",
    "updated_at": "<ISO8601>"
  }
  - revision 每次写入 +1，保存时可携带 expected_revision 做乐观并发校验；
    不一致时抛 WORKFLOW_CONFLICT，避免前端自动保存与 Agent 写入互相覆盖
  - 每个工作流独立一个 JSON 文件，绝不写入 config/config.json
  - variables 为画布局部变量（运行期命名空间为 local），由工作流自行持久化
  - 节点 id 不得为 global / local（两者是作用域变量命名空间）
  - 写入走 tempfile.mkstemp + os.replace，与 menu_service 的原子写约定一致

错误码：
  WORKFLOW_NOT_FOUND / WORKFLOW_INVALID / WORKFLOW_BAD_ID / RUN_NOT_FOUND
  节点执行：NODE_TOOL_FAILED / NODE_COMMAND_FAILED / NODE_HTTP_FAILED /
            NODE_CANCELLED / NODE_TIMEOUT / NODE_UNKNOWN / NODE_FAILED / VAR_NOT_FOUND

图校验（validate_workflow）：
  start / end 节点至少各一个（支持多入口、多出口）、节点 id 唯一、边两端节点存在、无环（Kahn）、
  工具节点必须有 data.menu/data.name 且工具真实存在（check_tools=False 跳过存在性）。

执行引擎：
  run_workflow 校验后创建运行记录，后台线程按拓扑序执行并立即返回 run_id；
  cancel_run 置位 cancel_event；get_run_status / list_runs 提供只读快照。
"""
from __future__ import annotations

import copy
import ipaddress
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
from pathlib import Path

from . import browser_automation, execute_service, global_variable_service
from . import llm_service, menu_service, node_schema

# 项目根（bridge/workflow_service.py → 上一级）；frozen = exe 旁
if getattr(sys, "frozen", False):
    _PROJECT_ROOT = Path(sys.executable).resolve().parent
else:
    _PROJECT_ROOT = Path(__file__).resolve().parent.parent

_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
# 工作流分组注册表（方案 B）：data/workflows/_groups.json，与 <id>.json 同目录
_WORKFLOW_GROUPS_FILENAME = "_groups.json"
_FILE_STEM_RE = re.compile(r"[^A-Za-z0-9_-]")
# 局部变量名称规则：首字符为中英文/下划线，其后允许数字与短横线
_VAR_NAME_RE = re.compile(r"^[A-Za-z_\u4e00-\u9fa5][A-Za-z0-9_\u4e00-\u9fa5-]{0,63}$")
_RESERVED_SCOPE_IDS = ("global", "local")
_DEFAULT_NAME = "未命名工作流"
_DEFAULT_VIEWPORT = {"x": 0, "y": 0, "zoom": 1}
_START_X, _START_Y = 120, 120


class WorkflowError(Exception):
    """工作流错误。

    output：可选——节点失败时仍可携带的结构化输出（如命令节点的
    stdout/stderr/exit_code），随 run 记录落盘并在前端失败态展示。
    """

    def __init__(self, code: str, message: str = "", output=None):
        self.code = code
        self.message = message
        self.output = output
        super().__init__(f"{code}: {message}")


def set_root(root) -> None:
    """覆写项目根（测试用临时目录，避免污染真实 data/workflows）。"""
    global _PROJECT_ROOT
    _PROJECT_ROOT = Path(root)


def project_root() -> Path:
    """当前项目根（与 menu_service 的单一真相源约定一致）。"""
    return _PROJECT_ROOT


def workflows_dir() -> Path:
    """工作流目录：<项目根>/data/workflows。"""
    return _PROJECT_ROOT / "data" / "workflows"


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="microseconds")


def _check_id(wid) -> str:
    """ID 白名单校验（同时防目录穿越）。"""
    s = str(wid or "").strip()
    if not _ID_RE.match(s):
        raise WorkflowError("WORKFLOW_BAD_ID", f"非法工作流 ID：{wid!r}")
    return s


def _path_for(wid) -> Path:
    return workflows_dir() / f"{_check_id(wid)}.json"


def _revision_of(workflow: dict) -> int:
    """读取 revision；旧文件没有该字段时视为 1。"""
    try:
        value = int(workflow.get("revision") or 1)
    except (TypeError, ValueError):
        value = 1
    return max(1, value)


def _atomic_write_json(path: Path, obj) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), prefix=".wf_")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(obj, f, ensure_ascii=False, indent=2)
        os.replace(tmp, path)
    except Exception:
        if os.path.exists(tmp):
            os.remove(tmp)
        raise


# ---- CRUD ----
def list_workflows() -> list:
    """返回 [{id, name, node_count, folder_id, updated_at}]，损坏文件跳过。"""
    d = workflows_dir()
    if not d.is_dir():
        return []
    out = []
    for p in d.glob("*.json"):
        if p.name == _WORKFLOW_GROUPS_FILENAME:
            continue
        if not _ID_RE.match(p.stem):
            continue
        try:
            data = json.loads(p.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        if not isinstance(data, dict):
            continue
        nodes = data.get("nodes")
        out.append({
            "id": p.stem,
            "name": str(data.get("name") or ""),
            "node_count": len(nodes) if isinstance(nodes, list) else 0,
            "folder_id": str(data.get("folder_id") or ""),
            "updated_at": str(data.get("updated_at") or ""),
        })
    out.sort(key=lambda x: x["updated_at"], reverse=True)
    return out


def get_workflow(wid) -> dict:
    """读取工作流（不存在抛 WORKFLOW_NOT_FOUND）。"""
    path = _path_for(wid)
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        raise WorkflowError("WORKFLOW_NOT_FOUND", f"工作流 {wid} 不存在")
    except (OSError, json.JSONDecodeError) as e:
        raise WorkflowError("WORKFLOW_INVALID", f"工作流文件损坏：{e}")
    if not isinstance(data, dict):
        raise WorkflowError("WORKFLOW_INVALID", f"工作流 {wid} 数据格式非法")
    # 旧文件没有 revision：读取时补一个默认值，不改写磁盘。
    data["revision"] = _revision_of(data)
    return data


def _variable_value_text(value) -> str:
    """变量值统一转字符串：容器走 JSON，None 视为空串。"""
    if value is None:
        return ""
    if isinstance(value, str):
        return value
    if isinstance(value, (dict, list)):
        return json.dumps(value, ensure_ascii=False)
    return str(value)


def _variable_json_problem(vtype: str, text: str):
    """object / array 的 JSON 合法性检查；返回错误描述，合法时返回 None。"""
    t = (vtype or "").strip().lower()
    is_array = t.startswith("array")
    if t != "object" and not is_array:
        return None
    try:
        parsed = json.loads(text)
    except (TypeError, ValueError):
        return "数组类型的值必须是合法 JSON" if is_array else "对象类型的值必须是合法 JSON"
    if is_array and not isinstance(parsed, list):
        return "array 类型的值必须是 JSON 数组"
    if t == "object" and not isinstance(parsed, dict):
        return "object 类型的值必须是 JSON 对象"
    return None


def _variable_errors(raw) -> list[str]:
    """顶层 variables 的严格校验错误（名称/唯一性/类型/JSON）。"""
    if raw is None:
        return []
    if not isinstance(raw, list):
        return ["variables 必须是数组"]
    errors: list[str] = []
    seen: set[str] = set()
    for index, item in enumerate(raw):
        label = f"局部变量第 {index + 1} 项"
        if not isinstance(item, dict):
            errors.append(f"{label}必须是对象")
            continue
        name = str(item.get("name") or "").strip()
        if not name:
            errors.append(f"{label}缺少名称")
        elif not _VAR_NAME_RE.match(name):
            errors.append(
                f"局部变量名称非法：{name!r}（仅中英文/数字/下划线/短横线，"
                f"1-64 位，且不得包含 . 与空白）")
        elif name in seen:
            errors.append(f"局部变量名称重复：{name}")
        if name:
            seen.add(name)
        vtype = str(item.get("type") or "").strip()
        if not vtype:
            errors.append(f"局部变量 {name} 缺少类型" if name else f"{label}缺少类型")
            continue
        problem = _variable_json_problem(vtype, _variable_value_text(item.get("value")))
        if problem:
            errors.append(f"局部变量 {name} 的{problem}" if name else f"{label}的{problem}")
    return errors


def _normalize_variables(raw, *, strict: bool) -> list:
    """归一化顶层局部变量：统一 value 为字符串并补齐 description。

    strict=True 校验名称规则/唯一性/类型/JSON（违反抛 WORKFLOW_INVALID）；
    strict=False 供自动保存使用：容错保留可识别的 dict 项（非法名称不阻断）。
    """
    if raw is None:
        return []
    if not isinstance(raw, list):
        if strict:
            raise WorkflowError("WORKFLOW_INVALID", "variables 必须是数组")
        return []
    if strict:
        errors = _variable_errors(raw)
        if errors:
            raise WorkflowError("WORKFLOW_INVALID", "；".join(errors))
    out: list = []
    seen: set[str] = set()
    for item in raw:
        if not isinstance(item, dict):
            continue
        name = str(item.get("name") or "").strip()
        if not name or name in seen:
            continue
        seen.add(name)
        out.append({
            "name": name,
            "type": str(item.get("type") or "").strip() or "string",
            "value": _variable_value_text(item.get("value")),
            "description": str(item.get("description") or "").strip(),
        })
    return out


def create_workflow(name: str) -> dict:
    """新建工作流：uuid4 hex 文件名，默认仅含一个 start 节点（120,120）。"""
    name = (name or "").strip() or _DEFAULT_NAME
    wid = uuid.uuid4().hex
    now = _now()
    wf = {
        "version": 1,
        "revision": 1,
        "id": wid,
        "name": name,
        "nodes": [
            {
                "id": uuid.uuid4().hex[:8],
                "type": "start",
                "x": _START_X,
                "y": _START_Y,
                "data": {},
            },
            {
                "id": uuid.uuid4().hex[:8],
                "type": "end",
                "x": _START_X + 320,
                "y": _START_Y,
                "data": {"return_mode": "vars", "return_items": []},
            },
        ],
        "edges": [],
        "variables": [],
        "viewport": dict(_DEFAULT_VIEWPORT),
        "folder_id": "",
        "created_at": now,
        "updated_at": now,
    }
    _atomic_write_json(_path_for(wid), wf)
    return wf


def save_workflow(workflow: dict, *, strict: bool = True,
                  expected_revision: int | None = None) -> dict:
    """保存工作流：id 合法且已存在；保留 created_at，刷新 updated_at；原子写。

    expected_revision 用于乐观并发控制：与磁盘上的 revision 不一致时抛
    WORKFLOW_CONFLICT，调用方应重新读取后合并或让用户选择。传 None 表示
    不校验（兼容旧调用与命令行脚本）。

    保存时做结构与图校验（check_tools=False）：工具引用失效允许先保存再修复，
    运行前由 workflow.validate（check_tools=True）拦截。
    strict=False 供自动保存使用：允许编辑中的中间态（如临时缺结束节点、成环），
    运行前仍会走严格校验，避免打断用户编辑。
    """
    if not isinstance(workflow, dict):
        raise WorkflowError("WORKFLOW_INVALID", "工作流数据必须是对象")
    wid = _check_id(workflow.get("id"))
    existing = get_workflow(wid)
    current_revision = _revision_of(existing)
    if expected_revision is not None:
        try:
            expected = int(expected_revision)
        except (TypeError, ValueError):
            raise WorkflowError("WORKFLOW_INVALID", "expected_revision 必须是整数")
        if expected != current_revision:
            raise WorkflowError(
                "WORKFLOW_CONFLICT",
                f"工作流已被其他操作修改（磁盘版本 {current_revision}，"
                f"提交版本 {expected}），请重新载入后再保存",
            )
    if strict:
        errors = validate_workflow(workflow, check_tools=False)
        if errors:
            raise WorkflowError("WORKFLOW_INVALID", "；".join(errors))
    now = _now()
    nodes = workflow.get("nodes")
    edges = workflow.get("edges")
    viewport = workflow.get("viewport")
    out = {
        "version": int(workflow.get("version") or 1),
        "revision": current_revision + 1,
        "id": wid,
        "name": str(workflow.get("name") or existing.get("name") or "").strip(),
        "nodes": nodes if isinstance(nodes, list) else [],
        "edges": edges if isinstance(edges, list) else [],
        "variables": _normalize_variables(workflow.get("variables"), strict=strict),
        "viewport": viewport if isinstance(viewport, dict) else dict(_DEFAULT_VIEWPORT),
        "folder_id": str(workflow.get("folder_id") or existing.get("folder_id") or ""),
        "created_at": str(existing.get("created_at") or now),
        "updated_at": now,
    }
    _atomic_write_json(_path_for(wid), out)
    return out


# ---------------------------------------------------------------- 分组（方案 B）
def _groups_path() -> Path:
    return workflows_dir() / _WORKFLOW_GROUPS_FILENAME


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
        gid = str(g.get("id") or "").strip()
        if not gid:
            continue
        order = g.get("order")
        out.append({
            "id": gid,
            "name": str(g.get("name") or "") or "未命名分组",
            "color": str(g.get("color") or ""),
            "order": int(order) if isinstance(order, int) else 0,
        })
    out.sort(key=lambda item: (item["order"], item["id"]))
    return out


def _save_groups(groups: list) -> None:
    _atomic_write_json(_groups_path(), groups)


def _find_group(gid) -> dict:
    target = _check_id(gid)
    for g in _load_groups():
        if g["id"] == target:
            return g
    raise WorkflowError("WORKFLOW_GROUP_NOT_FOUND", f"分组不存在：{gid}")


def list_groups() -> list:
    """返回工作流分组（按 order 升序），带出每组当前工作流数量。"""
    counts: dict = {}
    for item in list_workflows():
        fid = str(item.get("folder_id") or "")
        if fid:
            counts[fid] = counts.get(fid, 0) + 1
    groups = _load_groups()
    for g in groups:
        g["count"] = counts.get(g["id"], 0)
    return groups


def create_group(name: str, color: str = "") -> dict:
    gid = uuid.uuid4().hex
    order = max((g["order"] for g in _load_groups()), default=0) + 1
    group = {"id": gid, "name": (name or "").strip() or "未命名分组",
             "color": str(color or ""), "order": order}
    groups = _load_groups()
    groups.append(group)
    _save_groups(groups)
    group["count"] = 0
    return group


def _mutate_group(gid, **fields) -> dict:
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
        raise WorkflowError("WORKFLOW_GROUP_NOT_FOUND", f"分组不存在：{gid}")
    _save_groups(groups)
    return next(g for g in groups if g["id"] == target)


def rename_group(gid, name: str) -> dict:
    return _mutate_group(gid, name=(name or "").strip() or "未命名分组")


def set_group_color(gid, color: str = "") -> dict:
    return _mutate_group(gid, color=str(color or ""))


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


def delete_group(gid) -> dict:
    """删除分组：从注册表移除，并把该组下所有工作流的 folder_id 置空（不删工作流）。"""
    _find_group(gid)  # 校验存在
    target = _check_id(gid)
    _save_groups([g for g in _load_groups() if g["id"] != target])
    cleared = 0
    d = workflows_dir()
    if d.is_dir():
        for path in d.glob("*.json"):
            if path.name == _WORKFLOW_GROUPS_FILENAME or not _ID_RE.match(path.stem):
                continue
            try:
                doc = json.loads(path.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                continue
            if not isinstance(doc, dict):
                continue
            if str(doc.get("folder_id") or "") == target:
                doc["folder_id"] = ""
                doc["revision"] = _revision_of(doc) + 1
                doc["updated_at"] = _now()
                _atomic_write_json(path, doc)
                cleared += 1
    return {"ok": True, "id": target, "cleared": cleared}


def rename_workflow(wid, name: str) -> dict:
    """重命名工作流（名称非空）。"""
    wf = get_workflow(wid)
    name = (name or "").strip()
    if not name:
        raise WorkflowError("WORKFLOW_INVALID", "工作流名称不能为空")
    wf["name"] = name
    wf["revision"] = _revision_of(wf) + 1
    wf["updated_at"] = _now()
    wf.setdefault("version", 1)
    _atomic_write_json(_path_for(wid), wf)
    return wf


_SNAPSHOT_KEEP = 20
_SNAPSHOT_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,96}$")


def _snapshots_dir(wid) -> Path:
    return workflows_dir() / ".snapshots" / _check_id(wid)


def snapshot_workflow(wid, reason: str = "manual") -> str:
    """写入前保存一份快照，返回快照 ID；保留最近 _SNAPSHOT_KEEP 份。"""
    wf = get_workflow(wid)
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
    safe_reason = _FILE_STEM_RE.sub("", str(reason or "manual"))[:20] or "manual"
    sid = f"{stamp}_r{_revision_of(wf)}_{safe_reason}"
    folder = _snapshots_dir(wid)
    folder.mkdir(parents=True, exist_ok=True)
    _atomic_write_json(folder / f"{sid}.json", wf)
    files = sorted(folder.glob("*.json"))
    for old in files[:-_SNAPSHOT_KEEP]:
        try:
            old.unlink()
        except OSError:
            pass
    return sid


def get_snapshot(wid, snapshot_id) -> dict:
    sid = str(snapshot_id or "").strip()
    if not _SNAPSHOT_ID_RE.match(sid):
        raise WorkflowError("WORKFLOW_INVALID", "快照 ID 非法")
    path = _snapshots_dir(wid) / f"{sid}.json"
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        raise WorkflowError("WORKFLOW_NOT_FOUND", f"快照 {sid} 不存在")
    except (OSError, json.JSONDecodeError) as e:
        raise WorkflowError("WORKFLOW_INVALID", f"快照文件损坏：{e}")
    if not isinstance(data, dict):
        raise WorkflowError("WORKFLOW_INVALID", "快照数据格式非法")
    return data


def latest_snapshot_id(wid) -> str:
    folder = _snapshots_dir(wid)
    if not folder.is_dir():
        return ""
    files = sorted(folder.glob("*.json"))
    return files[-1].stem if files else ""


def restore_snapshot(wid, snapshot_id: str = "", *,
                     expected_revision: int | None = None) -> dict:
    """恢复快照到工作流；恢复本身也走 save_workflow，版本号继续递增。"""
    sid = str(snapshot_id or "").strip() or latest_snapshot_id(wid)
    if not sid:
        raise WorkflowError("WORKFLOW_NOT_FOUND", "没有可恢复的快照")
    snap = get_snapshot(wid, sid)
    snap["id"] = _check_id(wid)
    return save_workflow(snap, strict=False, expected_revision=expected_revision)


def delete_workflow(wid) -> dict:
    """删除 JSON 文件，best-effort 释放浏览器会话并清理截图目录。"""
    path = _path_for(wid)
    if not path.is_file():
        raise WorkflowError("WORKFLOW_NOT_FOUND", f"工作流 {wid} 不存在")
    path.unlink()
    if sys.platform == "win32":
        try:
            from . import native_browser

            native_browser.release_session(f"wf::{path.stem}")
        except Exception:  # noqa: BLE001 —— 释放失败不能影响删除本身
            pass
    shutil.rmtree(workflows_dir() / "screenshots" / path.stem, ignore_errors=True)
    shutil.rmtree(_snapshots_dir(path.stem), ignore_errors=True)
    return {"deleted": path.stem}


# ---- 图校验 ----
def _tool_exists(menu: str, name: str) -> bool:
    """在菜单配置内跨导航查找工具（get_menu_entry 不存在时视为引用失效）。"""
    try:
        entry = menu_service.get_menu_entry(menu)
    except menu_service.MenuError:
        return False
    navs = entry.get("navigation_bar_name")
    if not isinstance(navs, dict):
        return False
    for tools in navs.values():
        if isinstance(tools, list) and any(
                isinstance(t, dict) and str(t.get("工具名称", "")) == name for t in tools):
            return True
    return False


#: 变量引用校验跳过的节点类型：
#: - start 不参与插值（其变量默认值按字面量输出）；
#: - code / browser_js 运行时 strict=False，未知 ${...} 会原样保留（常见于 JS 模板字符串）。
_REF_LENIENT_TYPES = {"start", "code", "browser_js"}
#: 容器节点的 body 延迟到子运行插值，顶层校验不扫描，避免把子画布引用误判为失效。
_REF_CONTAINER_TYPES = {"loop", "batch", "async_task", "fanout"}


def _iter_string_values(value):
    """递归收集 data 中的字符串值（dict 只遍历 value；运行时不对 key 插值）。"""
    if isinstance(value, str):
        yield value
    elif isinstance(value, dict):
        for item in value.values():
            yield from _iter_string_values(item)
    elif isinstance(value, list):
        for item in value:
            yield from _iter_string_values(item)


def _iter_variable_refs(text: str):
    """提取 ${...} 引用；$${...} 是转义字面量，按运行时语义跳过。"""
    if "${" not in text:
        return
    cleaned = text.replace("$${", "")
    for match in _VAR_RE.finditer(cleaned):
        ref = match.group(1).strip()
        if ref:
            yield ref


def _iter_node_ref_strings(node: dict):
    """按运行时实际插值范围提取字符串，避免对 deepcopy 字段误报。

    - end：return_text + return_items[].value（按 item 逐个解析，嵌套对象不插值）；
    - workflow：inputs[].value（同上）；
    - 其它节点：data 递归插值，容器节点排除延迟执行的 body。
    """
    ntype = str(node.get("type") or "")
    data = node.get("data") if isinstance(node.get("data"), dict) else {}
    if ntype == "end":
        text = data.get("return_text")
        if isinstance(text, str):
            yield text
        for item in data.get("return_items") or []:
            if isinstance(item, dict) and isinstance(item.get("value"), str):
                yield item["value"]
        return
    if ntype == "workflow":
        for item in data.get("inputs") or []:
            if isinstance(item, dict) and isinstance(item.get("value"), str):
                yield item["value"]
        return
    if ntype in _REF_CONTAINER_TYPES:
        data = {k: v for k, v in data.items() if k != "body"}
    yield from _iter_string_values(data)


def _variable_ref_errors(nodes, known: set, active, workflow: dict) -> list[str]:
    """校验节点 data 中的 ${...} 引用目标是否存在。

    只做“目标节点 / global / local 变量是否存在”的硬校验；
    字段是否存在依赖运行期动态结构（HTTP body、代码输出等），留给运行时兜底。
    与运行前必填校验一致：只检查从开始节点可达的节点。
    """
    local_names = {
        str(v.get("name") or "").strip()
        for v in (workflow.get("variables") or [])
        if isinstance(v, dict) and str(v.get("name") or "").strip()
    }
    try:
        global_names = {
            str(v.get("name") or "").strip()
            for v in global_variable_service.list_variables()
            if str(v.get("name") or "").strip()
        }
    except Exception:  # noqa: BLE001 —— 全局变量文件损坏不应阻断图校验
        global_names = set()

    errors: list[str] = []
    seen: set[tuple[str, str]] = set()
    for n in nodes:
        if not isinstance(n, dict) or not active(n):
            continue
        nid = str(n.get("id") or "")
        ntype = str(n.get("type") or "")
        if ntype in _REF_LENIENT_TYPES:
            continue
        for text in _iter_node_ref_strings(n):
            for ref in _iter_variable_refs(text):
                key = (nid, ref)
                if key in seen:
                    continue
                seen.add(key)
                head, _, rest = ref.partition(".")
                if head in _RESERVED_SCOPE_IDS:
                    name = rest.split(".", 1)[0].strip()
                    names = global_names if head == "global" else local_names
                    if not name:
                        errors.append(
                            f"节点 {nid}（{ntype}）引用的变量 ${{{ref}}} 缺少变量名")
                    elif name not in names:
                        errors.append(
                            f"节点 {nid}（{ntype}）引用的变量 ${{{ref}}} 未定义：{head}.{name}")
                    continue
                # 扇出节点：${fanout.index/item/length/key} 由运行时逐项注入
                if head == "fanout" and ntype == "fanout":
                    continue
                if head not in known:
                    errors.append(
                        f"节点 {nid}（{ntype}）引用的变量 ${{{ref}}} 目标节点不存在：{head}")
    return errors


def validate_workflow(workflow: dict, check_tools: bool = True,
                      _stack: list | None = None) -> list[str]:
    """返回错误字符串列表（空 = 合法）。不抛异常，便于 RPC 直接回传。

    _stack 为内部递归用的调用链（当前工作流 + 祖先），用于工作流节点的
    自调用/循环调用/深度校验；外部调用保持默认 None 即可。
    """
    if not isinstance(workflow, dict):
        return ["工作流数据必须是对象"]

    errors: list[str] = []
    wid = workflow.get("id")
    stack = list(_stack or [])
    if isinstance(wid, str) and wid and wid not in stack:
        stack.append(wid)
    if not isinstance(wid, str) or not _ID_RE.match(wid):
        errors.append(f"非法工作流 ID：{wid!r}")

    raw_nodes = workflow.get("nodes")
    raw_edges = workflow.get("edges")
    if not isinstance(raw_nodes, list):
        errors.append("nodes 必须是数组")
        raw_nodes = []
    if not isinstance(raw_edges, list):
        errors.append("edges 必须是数组")
        raw_edges = []

    # 节点 id 收集与唯一性
    ids: list[str] = []
    for i, n in enumerate(raw_nodes):
        if not isinstance(n, dict):
            errors.append(f"第 {i + 1} 个节点格式非法")
            continue
        nid = n.get("id")
        if not isinstance(nid, str) or not nid:
            errors.append(f"第 {i + 1} 个节点缺少 id")
            continue
        if nid in _RESERVED_SCOPE_IDS:
            # global / local 是作用域变量命名空间，节点输出不得覆盖
            errors.append(f"节点 id 不得使用保留名：{nid}")
        ids.append(nid)
    seen: set[str] = set()
    reported: set[str] = set()
    for nid in ids:
        if nid in seen and nid not in reported:
            errors.append(f"节点 id 重复：{nid}")
            reported.add(nid)
        seen.add(nid)

    # 开始节点至少一个（支持多入口）
    start_count = sum(
        1 for n in raw_nodes if isinstance(n, dict) and n.get("type") == "start")
    if start_count < 1:
        errors.append(f"必须至少一个开始节点（当前 {start_count} 个）")

    # 结束节点至少一个（支持多出口）
    end_count = sum(
        1 for n in raw_nodes if isinstance(n, dict) and n.get("type") == "end")
    if end_count < 1:
        errors.append(f"必须至少一个结束节点（当前 {end_count} 个）")

    # 边端点存在性
    known = set(ids)
    # 便利贴为纯注释节点：禁止作为任何边的端点
    types_by_id: dict[str, str] = {}
    for n in raw_nodes:
        if isinstance(n, dict) and isinstance(n.get("id"), str):
            types_by_id[str(n["id"])] = str(n.get("type") or "")
    for i, e in enumerate(raw_edges):
        if not isinstance(e, dict):
            errors.append(f"第 {i + 1} 条边格式非法")
            continue
        src, dst = e.get("source"), e.get("target")
        label = e.get("id") or i + 1
        if not isinstance(src, str) or not src:
            errors.append(f"边 {label} 缺少 source")
        elif src not in known:
            errors.append(f"边 {label} 的起点节点不存在：{src}")
        if not isinstance(dst, str) or not dst:
            errors.append(f"边 {label} 缺少 target")
        elif dst not in known:
            errors.append(f"边 {label} 的终点节点不存在：{dst}")
        # 便利贴不能连线（端点为 note 节点的边直接拒绝）
        if (isinstance(src, str) and src in known and types_by_id.get(src) == "note"
                or isinstance(dst, str) and dst in known and types_by_id.get(dst) == "note"):
            errors.append(f"边 {label} 连接了便利贴节点，便利贴不能连线")
        # 分组容器同样不能连线（端点为 group 节点的边直接拒绝）
        if (isinstance(src, str) and src in known and types_by_id.get(src) == "group"
                or isinstance(dst, str) and dst in known and types_by_id.get(dst) == "group"):
            errors.append(f"边 {label} 连接了分组节点，分组不能连线")

    # 环校验：剔除 IF 回跳边后跑 Kahn，剩余仍成环则报错
    lb_edges = _loopback_edges(workflow)
    triggers_map, connector_keys = _loopback_triggers(workflow)
    # 触发边 key 集合：Kahn/拓扑序/闭包剔除对象；连接器保留为普通边
    trigger_keys = {v["key"] for v in triggers_map.values()}
    # 收集回跳边详情（源/目标/label/edge dict），供区域合法性检查
    lb_details: list[tuple[str, str, str, dict]] = []  # (src, dst, key, e)
    adj_no_lb: dict[str, list[str]] = {nid: [] for nid in ids}
    indeg = {nid: 0 for nid in ids}
    for i, e in enumerate(raw_edges):
        if not isinstance(e, dict):
            continue
        src, dst = e.get("source"), e.get("target")
        if src in known and dst in known:
            key = _loopback_edge_key(e, i)
            if key in trigger_keys:
                lb_details.append((str(src), str(dst), key, e))
            else:
                # 连接器与普通边都进 DAG（连接器参与 Kahn 顺序约束与 IF 分支门控）
                adj_no_lb[src].append(dst)
                indeg[dst] += 1
    # Kahn on DAG (只剔除触发边，连接器保留)
    queue = [nid for nid in ids if indeg[nid] == 0]
    visited = 0
    while queue:
        cur = queue.pop()
        visited += 1
        for nxt in adj_no_lb[cur]:
            indeg[nxt] -= 1
            if indeg[nxt] == 0:
                queue.append(nxt)
    if visited < len(known):
        errors.append("工作流存在环，无法按拓扑顺序执行")
    # 回跳链合法性检查（同目标串联链规则）
    if not any("工作流存在环" in e for e in errors):
        known_types = {n.get("id"): str(n.get("type") or "") for n in raw_nodes
                       if isinstance(n, dict)}
        # ① 触发边目标唯一性：全链同一 T，否则拒绝
        targets = {v["target"] for v in triggers_map.values()}
        if len(targets) > 1:
            # 找与首个 T 不同的那条边，报错时指向它
            first_t = next(iter(targets))
            for src, dst, key, e in lb_details:
                if dst != first_t:
                    label = e.get("id") or key
                    errors.append(f"嵌套回跳（回跳目标不同）暂不支持（边 {label}）")
                    break
        # ② T 不得为 IF 节点
        if len(targets) == 1:
            t = next(iter(targets))
            if known_types.get(t) == "if":
                errors.append(f"回跳目标不能是 IF 节点（边 {next(iter(trigger_keys))}）")
        # ③ 同一 IF 多条触发边 → 报错（取首条以外的边）
        for src, dst, key, e in lb_details:
            if key in trigger_keys and key != triggers_map.get(src, {}).get("key"):
                label = e.get("id") or key
                errors.append(f"IF 节点只能有一条回跳触发边（边 {label}）")
                break
        # ④ 同 T 触发 IF 两两串行：在「剔触发边、留连接器/普通边」图上算可达性
        if not errors:
            # 用 adj_no_lb（剔触发边、含连接器）做一轮 Kahn 得拓扑序，供排序用
            indeg2 = {nid: 0 for nid in ids}
            adj2: dict[str, list[str]] = {nid: [] for nid in ids}
            for s2, ds in adj_no_lb.items():
                for d2 in ds:
                    adj2[s2].append(d2)
                    indeg2[d2] += 1
            kq = [nid for nid in ids if indeg2[nid] == 0]
            topo = []
            while kq:
                cur = kq.pop(0)
                topo.append(cur)
                for nxt in adj2[cur]:
                    indeg2[nxt] -= 1
                    if indeg2[nxt] == 0:
                        kq.append(nxt)
            pos = {nid: idx for idx, nid in enumerate(topo)}
            tfs = sorted(triggers_map.keys(), key=lambda x: pos.get(x, 0))
            # 前向可达性（从每个触发 IF 出发，沿 adj_no_lb 走，含连接器/普通边）
            reach: dict[str, set[str]] = {}
            for s in tfs:
                seen: set[str] = set()
                dq = [s]
                while dq:
                    cur = dq.pop()
                    for nxt in adj_no_lb.get(cur, []):
                        if nxt not in seen:
                            seen.add(nxt)
                            dq.append(nxt)
                reach[s] = seen
            # 每个触发 IF 对应的边 label（边 id，无 id 时用 key）
            tf_edge: dict[str, str] = {}
            for s, dst, key, e in lb_details:
                if key in trigger_keys:
                    tf_edge[s] = str(e.get("id") or key)
            n_tf = len(tfs)
            serial_ok = True
            for i2 in range(n_tf):
                for j2 in range(i2 + 1, n_tf):
                    a, b = tfs[i2], tfs[j2]
                    if b not in reach.get(a, set()) and a not in reach.get(b, set()):
                        la = tf_edge.get(a, "?")
                        lb2 = tf_edge.get(b, "?")
                        errors.append(
                            f"回跳 IF 需串联成一条链（边 {la} 与 {lb2} 所在 IF 互不串联）")
                        serial_ok = False
                        break
                if not serial_ok:
                    break
        # ⑤ 区域容器节点禁令（闭包图只剔触发边，连接器保留）
        if not errors:
            rev_adj: dict[str, list[str]] = {nid: [] for nid in ids}
            for s2, ds in adj_no_lb.items():
                for d2 in ds:
                    rev_adj[d2].append(s2)
            t = next(iter(targets)) if targets else None
            last_if = tfs[-1] if tfs else None
            if t is not None and last_if is not None:
                seen_fwd: set[str] = set()
                dq = [t]
                while dq:
                    cur = dq.pop()
                    seen_fwd.add(cur)
                    for nxt in adj_no_lb.get(cur, []):
                        if nxt not in seen_fwd:
                            dq.append(nxt)
                seen_rev: set[str] = set()
                dq2 = [last_if]
                while dq2:
                    cur2 = dq2.pop()
                    seen_rev.add(cur2)
                    for p in rev_adj.get(cur2, []):
                        if p not in seen_rev:
                            dq2.append(p)
                region = seen_fwd & seen_rev
                region.add(last_if)
                region.add(t)
                for nid in sorted(region):
                    ntype = known_types.get(nid, "")
                    if ntype in ("loop", "batch", "async_task", "fanout"):
                        label = tf_edge.get(last_if, "?")
                        errors.append(f"IF 回跳区域（边 {label}）内含容器节点 {nid}，暂不支持")
                        break

    # 运行前校验只针对从开始节点可达的节点：画布上未连线的孤立节点不会执行，
    # 其必填项缺失不应阻断整条流程（与 _execute_run 的跳过逻辑保持一致）。
    reachable = _reachable_from_starts(workflow) if check_tools else None

    def _active(node: dict) -> bool:
        nid = node.get("id")
        return reachable is None or not isinstance(nid, str) or nid in reachable

    # 变量引用完整性：运行前拦截“引用了已删除节点/不存在的作用域变量”。
    # 保存与自动保存（check_tools=False）仍放行，避免删除节点后打断编辑。
    if check_tools:
        errors.extend(_variable_ref_errors(raw_nodes, known, _active, workflow))

    # 工具节点：data.menu/data.name 必填，可选校验工具真实存在
    for n in raw_nodes:
        if not isinstance(n, dict) or n.get("type") != "tool":
            continue
        if not _active(n):
            continue
        nid = n.get("id")
        data = n.get("data") if isinstance(n.get("data"), dict) else {}
        menu = str(data.get("menu") or "").strip()
        name = str(data.get("name") or "").strip()
        if not menu or not name:
            errors.append(f"工具节点 {nid} 缺少 data.menu/data.name")
            continue
        if check_tools and not _tool_exists(menu, name):
            errors.append(f"工具节点 {nid} 引用的工具不存在：{menu} / {name}")

    # 插件节点：plugin_id / tool 必填，可选校验插件与工具真实存在
    if check_tools:
        from . import plugin_service
        for n in raw_nodes:
            if not isinstance(n, dict) or n.get("type") != "plugin":
                continue
            if not _active(n):
                continue
            nid = n.get("id")
            data = n.get("data") if isinstance(n.get("data"), dict) else {}
            pid = str(data.get("plugin_id") or "").strip()
            tool = str(data.get("tool") or "").strip()
            if not pid or not tool:
                errors.append(f"插件节点 {nid} 缺少 data.plugin_id/data.tool")
                continue
            try:
                tool_schema = plugin_service.plugin_tool(pid, tool)
            except plugin_service.PluginError as e:
                errors.append(f"插件节点 {nid} 引用失效：{e.message}")
                continue
            raw_inputs = data.get("inputs")
            inputs = raw_inputs if isinstance(raw_inputs, dict) else {}
            missing = [
                str(spec.get("label") or spec.get("name"))
                for spec in (tool_schema.get("inputs") or [])
                if isinstance(spec, dict) and spec.get("required")
                and inputs.get(str(spec.get("name") or "")) in (None, "", [], {})
            ]
            if missing:
                errors.append(f"插件节点 {nid} 缺少必填输入：{'、'.join(missing)}")

    # 顶层局部变量：保存与运行都会拦截（自动保存由 strict=False 放行中间态）
    errors.extend(_variable_errors(workflow.get("variables")))

    # 子画布（loop / batch / async_task）不允许包含便利贴/分组节点（保存与运行都拦截）
    for n in raw_nodes:
        if not isinstance(n, dict):
            continue
        ntype = str(n.get("type") or "")
        if ntype in ("loop", "batch", "async_task", "fanout"):
            data = n.get("data") if isinstance(n.get("data"), dict) else {}
            body = data.get("body")
            body_nodes = body.get("nodes") if isinstance(body, dict) else None
            if isinstance(body_nodes, list) and any(
                    isinstance(bn, dict) and bn.get("type") == "note"
                    for bn in body_nodes):
                errors.append(
                    f"节点 {n.get('id')}（{ntype}）的子画布不能包含便利贴节点")
            if isinstance(body_nodes, list) and any(
                    isinstance(bn, dict) and bn.get("type") == "group"
                    for bn in body_nodes):
                errors.append(
                    f"节点 {n.get('id')}（{ntype}）的子画布不能包含分组节点")

    # 节点必填配置只在运行前校验；保存时允许保留未完成配置
    if not check_tools:
        return errors

    # 节点必填配置（运行前拦截空配置，避免执行到一半才失败）
    # 必填项来自 bridge/node_schema.py：前端节点面板与 Agent 工具共用同一份定义。
    required_fields = node_schema.NODE_REQUIRED_FIELDS
    for n in raw_nodes:
        if not isinstance(n, dict):
            continue
        if not _active(n):
            continue
        ntype = str(n.get("type") or "")
        data = n.get("data") if isinstance(n.get("data"), dict) else {}
        # 绑定全局 Agent 后模型/接口地址由定义统一提供，节点只校验任务提示词
        bound_agent_id = ""
        if ntype == "agent":
            bound_agent_id = str(data.get("agent_id") or "").strip()
            if bound_agent_id and check_tools:
                from . import agent_profile_service
                try:
                    agent_profile_service.get_agent(bound_agent_id)
                except agent_profile_service.AgentProfileError as e:
                    errors.append(
                        f"Agent 节点 {n.get('id')} 引用的 Agent 不存在：{bound_agent_id}")
        skip_fields = {"model", "base_url"} if bound_agent_id else set()
        for key, label in required_fields.get(ntype, ()):
            if key in skip_fields:
                continue
            if not str(data.get(key) or "").strip():
                errors.append(f"节点 {n.get('id')}（{ntype}）缺少{label}")
        if ntype == "llm":
            attachments = data.get("attachments")
            has_attachment = isinstance(attachments, list) and any(
                isinstance(a, dict) and str(a.get("value") or "").strip()
                for a in attachments)
            if not str(data.get("prompt") or "").strip() and not has_attachment:
                errors.append(f"节点 {n.get('id')}（llm）缺少提示词或附件")
        if ntype == "delay":
            raw_seconds = str(data.get("seconds") or "").strip()
            if "${" not in raw_seconds and _float_or(raw_seconds, 0) <= 0:
                errors.append(f"节点 {n.get('id')}（delay）的延时秒数必须大于 0")
        if ntype == "async_task":
            body = data.get("body")
            body_nodes = body.get("nodes") if isinstance(body, dict) else None
            if not isinstance(body_nodes, list) or not body_nodes:
                errors.append(f"节点 {n.get('id')}（async_task）缺少子画布节点")
        if ntype == "workflow":
            errors.extend(_validate_workflow_node(n, data, wid, stack))
        if ntype == "fanout":
            errors.extend(_validate_fanout_node(n, data))

    return errors


def _validate_fanout_node(node: dict, data: dict) -> list[str]:
    """扇出节点按 mode 做配置校验（运行时校验，与节点必填校验同阶段）。"""
    nid = node.get("id")
    errors: list[str] = []
    mode = str(data.get("mode") or "agent").strip().lower()
    if mode not in _FANOUT_MODES:
        return [f"节点 {nid}（fanout）的 mode 无效：{mode or '(空)'}"]
    if mode == "agent":
        bound_id = str(data.get("agent_id") or "").strip()
        if bound_id:
            from . import agent_profile_service
            try:
                agent_profile_service.get_agent(bound_id)
            except agent_profile_service.AgentProfileError:
                errors.append(f"节点 {nid}（fanout）引用的 Agent 不存在：{bound_id}")
        if not str(data.get("prompt") or "").strip():
            errors.append(f"节点 {nid}（fanout）缺少任务提示词")
        if not bound_id:
            for key, label in (("model", "模型"), ("base_url", "接口地址")):
                if not str(data.get(key) or "").strip():
                    errors.append(f"节点 {nid}（fanout）缺少{label}")
    elif mode == "browser":
        steps = data.get("steps")
        has_steps = isinstance(steps, list) and any(isinstance(s, dict) for s in steps)
        if not has_steps and not str(data.get("url") or "").strip():
            errors.append(f"节点 {nid}（fanout）缺少 steps 或 url")
        for step in steps if isinstance(steps, list) else []:
            if not isinstance(step, dict):
                continue
            action = str(step.get("action") or "").strip().lower()
            if action not in _BROWSER_FANOUT_ACTIONS:
                errors.append(
                    f"节点 {nid}（fanout）存在未知浏览器动作：{action or '(空)'}")
            elif action == "open" and not str(step.get("url") or "").strip():
                errors.append(f"节点 {nid}（fanout）的 open 步骤缺少 url")
            elif action in ("wait", "click", "input", "extract") and not str(
                    step.get("selector") or "").strip():
                errors.append(f"节点 {nid}（fanout）的 {action} 步骤缺少 selector")
            elif action == "js" and not str(step.get("script") or "").strip():
                errors.append(f"节点 {nid}（fanout）的 js 步骤缺少 script")
    else:
        body = data.get("body")
        body_nodes = body.get("nodes") if isinstance(body, dict) else None
        if not isinstance(body_nodes, list) or not body_nodes:
            errors.append(f"节点 {nid}（fanout）缺少子画布节点")
    return errors


def _validate_workflow_node(node: dict, data: dict, wid, stack: list[str]) -> list[str]:
    """校验工作流节点：目标存在/非自身/无循环/深度/目标严格校验/输入映射。"""
    target_id = str(data.get("workflow_id") or "").strip()
    if not target_id:
        return []  # required_fields 已报告
    nid = node.get("id")
    if target_id == wid:
        return [f"工作流节点 {nid} 不能调用自身"]
    if target_id in stack:
        path = " → ".join([*stack, target_id])
        return [f"工作流节点 {nid} 存在循环调用：{path}"]
    if len(stack) >= 5:
        return [f"工作流节点 {nid} 调用深度超过上限 5"]
    try:
        target = get_workflow(target_id)
    except WorkflowError:
        return [f"工作流节点 {nid} 的目标工作流不存在：{target_id}"]

    errors: list[str] = []
    sub_errors = validate_workflow(target, check_tools=True, _stack=stack)
    if sub_errors:
        errors.append(
            f"工作流节点 {nid} 的目标工作流校验失败：{'；'.join(sub_errors[:3])}")
    decls = _workflow_start_inputs(target)
    mapping: dict = {}
    raw_inputs = data.get("inputs")
    for item in raw_inputs if isinstance(raw_inputs, list) else []:
        if not isinstance(item, dict):
            continue
        name = str(item.get("name") or "").strip()
        if not name:
            continue
        if name not in decls:
            errors.append(f"工作流节点 {nid} 的输入 {name} 在目标工作流中不存在")
            continue
        mapping[name] = item.get("value")
    # 必填输入：显式映射不能为空；未映射时目标自身默认值不能为空
    for name, decl in decls.items():
        if not decl.get("required"):
            continue
        if name in mapping:
            if _call_value_empty(mapping[name]):
                errors.append(f"工作流节点 {nid} 缺少必填输入：{name}")
        elif _call_value_empty(decl.get("value")):
            errors.append(f"工作流节点 {nid} 缺少必填输入：{name}")
    return errors


# ---- 执行引擎 ----
# 运行注册表：run_id -> 运行记录（线程安全）。后台线程顺序执行节点，RPC handler 只拿 run_id。
_runs: "dict[str, dict]" = {}
_runs_lock = threading.RLock()
_MAX_RUNS = 200
_MAX_LOOP_ITERATIONS = 10000
_MAX_BATCH_ITEMS = 10000
_MAX_BATCH_CONCURRENCY = 16
_IF_MAX_RETRIES_DEFAULT = 5
_IF_MAX_RETRIES_CAP = 50
_IF_LOOPBACK_RUN_CAP = 200
_SECRET_KEYS = {
    "api_key", "apikey", "authorization", "token", "password", "secret",
    "cookie", "set-cookie", "x-api-key", "proxy-authorization",
}


def _prune_runs_locked() -> None:
    """限制内存中运行记录数量，只淘汰已结束的最旧记录。"""
    overflow = len(_runs) - _MAX_RUNS
    if overflow <= 0:
        return
    finished = [
        (rid, r) for rid, r in _runs.items() if r.get("status") != "running"
    ]
    finished.sort(key=lambda item: str(item[1].get("started_at") or ""))
    for rid, _ in finished[:overflow]:
        _runs.pop(rid, None)


# ---- 运行状态持久化 + 操作日志 + 暂停控制 ----
# 运行态落盘目录：<项目根>/data/run_states/<run_id>.json（与产物归档 data/runs 分离）
_RUNS_STATE_DIR_NAME = "run_states"
_OPERATION_LOG_CAP = 1000


def runs_state_dir() -> Path:
    """运行状态持久化目录。"""
    return _PROJECT_ROOT / "data" / _RUNS_STATE_DIR_NAME


def _run_state_path(run_id) -> Path:
    return runs_state_dir() / f"{_safe_file_stem(run_id)}.json"


def _run_snapshot(run: dict) -> dict:
    """运行记录快照（get_run_status 返回值即持久化格式，二者保持同构）。"""
    with run["lock"]:
        return {
            "run_id": run["run_id"],
            "workflow_id": run["workflow_id"],
            "status": run["status"],
            "recovered": run.get("recovered", False),
            "started_at": run["started_at"],
            "finished_at": run["finished_at"],
            "paused": bool(run.get("paused", False)),
            "pause_target": run.get("pause_target"),
            "nodes": {nid: _node_snapshot(rec)
                      for nid, rec in (run.get("nodes") or {}).items()},
            "variables": copy.deepcopy(run.get("variables") or {}),
            "branches": copy.deepcopy(run.get("branches") or {}),
            "operation_log": copy.deepcopy(run.get("operation_log") or []),
            "fanouts": copy.deepcopy(run.get("fanouts") or {}),
        }


def _persist_run_state(run: dict) -> None:
    """原子落盘顶层运行状态（节点更新 / 暂停恢复 / 扇出进度 / 结束均触发）。

    子运行（loop/batch/async/workflow 子画布）不落盘，避免文件数膨胀；
    持久化失败只忽略，不能影响执行与事件推送。
    """
    if not run.get("_persist"):
        return
    try:
        snapshot = _run_snapshot(run)
        snapshot["updated_at"] = _now()
        path = _run_state_path(run["run_id"])
        path.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=str(path.parent),
                                   prefix=".state-", suffix=".tmp")
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                json.dump(snapshot, f, ensure_ascii=False, default=str)
            os.replace(tmp, path)
        except Exception:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise
    except Exception:  # noqa: BLE001 —— 落盘失败不能影响运行
        pass


def _load_persisted_run(run_id) -> dict | None:
    """从磁盘读取已落盘运行快照；不存在或损坏返回 None。"""
    rid = str(run_id or "").strip()
    if not rid:
        return None
    try:
        path = _run_state_path(rid)
        if not path.is_file():
            return None
        data = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(data, dict) and data.get("run_id") == rid:
            data.setdefault("paused", False)
            data.setdefault("pause_target", None)
            data.setdefault("operation_log", [])
            data.setdefault("fanouts", {})
            return data
    except Exception:  # noqa: BLE001
        pass
    return None


def _list_persisted_run_summaries() -> list[dict]:
    """磁盘上的运行摘要（给 list_runs 在内存淘汰 / 重启后兜底）。"""
    out: list[dict] = []
    try:
        directory = runs_state_dir()
        if not directory.is_dir():
            return out
        for path in directory.glob("*.json"):
            try:
                data = json.loads(path.read_text(encoding="utf-8"))
            except Exception:  # noqa: BLE001
                continue
            if not isinstance(data, dict) or not data.get("run_id"):
                continue
            out.append({
                "run_id": str(data.get("run_id")),
                "workflow_id": str(data.get("workflow_id") or ""),
                "status": str(data.get("status") or ""),
                "started_at": str(data.get("started_at") or ""),
                "finished_at": data.get("finished_at"),
                "paused": bool(data.get("paused", False)),
            })
    except Exception:  # noqa: BLE001
        pass
    return out


def _new_pause_ctl() -> dict:
    """暂停控制器：顶层运行与其子运行共享同一实例（暂停可穿透 loop/batch 子画布）。

    event 置位 = 允许执行（未暂停）；清除 = 暂停等待恢复。
    target 非空时仅在该节点（且 belonged 目标运行）开始前生效，实现「指定步骤前暂停」。
    """
    ctl = {
        "lock": threading.RLock(),
        "event": threading.Event(),
        "requested": False,
        "paused": False,
        "target": None,
        "target_run_id": None,
        "reason": "",
    }
    ctl["event"].set()
    return ctl


def _append_operation(run: dict, action: str, *, node_id=None, reason="",
                      actor="", emit_op: bool = True, **extra) -> dict:
    """追加操作日志（暂停 / 恢复 / 取消 / 结束等），落盘并可选广播事件。"""
    entry = {
        "id": uuid.uuid4().hex[:12],
        "at": _now(),
        "action": action,
    }
    if node_id:
        entry["node_id"] = str(node_id)
    if reason:
        entry["reason"] = str(reason)
    if actor:
        entry["actor"] = str(actor)
    entry.update(extra)
    with run["lock"]:
        log = run.setdefault("operation_log", [])
        log.append(entry)
        if len(log) > _OPERATION_LOG_CAP:
            del log[:-_OPERATION_LOG_CAP]
    _persist_run_state(run)
    if emit_op:
        _emit_event(run.get("_emit"), "workflow.run.operation", {
            "run_id": run.get("run_id"),
            "workflow_id": run.get("workflow_id"),
            "operation": copy.deepcopy(entry),
        })
    return entry


def _pause_gate(run: dict, node_id: str, emit=None) -> None:
    """节点开始前的暂停闸门：命中暂停请求则阻塞直到恢复或取消。

    子运行共享顶层 pause_ctl：无目标节点时暂停对所有子画布生效；
    指定 target 时只在目标运行的目标节点前生效。
    """
    ctl = run.get("pause_ctl")
    if not ctl:
        return
    while True:
        with ctl["lock"]:
            if not ctl.get("requested"):
                if ctl.get("paused"):
                    ctl["paused"] = False
                if run.get("_persist"):
                    with run["lock"]:
                        run["paused"] = False
                        run["pause_target"] = None
                return
            target = ctl.get("target")
            scope_run = ctl.get("target_run_id")
            if target:
                if target != node_id:
                    return
                if scope_run and scope_run != run.get("run_id"):
                    return
            if not ctl.get("paused"):
                ctl["paused"] = True
        if run.get("_persist"):
            with run["lock"]:
                if run.get("status") == "running":
                    run["paused"] = True
            rec = (run.get("nodes") or {}).get(node_id)
            if isinstance(rec, dict):
                with run["lock"]:
                    rec["logs"].append("运行处于暂停状态，等待恢复后执行")
                _emit_node(emit, run, rec)
        if run["cancel_event"].is_set():
            with ctl["lock"]:
                ctl["paused"] = False
            if run.get("_persist"):
                with run["lock"]:
                    run["paused"] = False
                    run["pause_target"] = None
            raise WorkflowError("NODE_CANCELLED", "暂停期间运行已取消")
        # 50ms 轮询：暂停期间仍需及时响应取消（cancel_run 会同时置位 event）
        if ctl["event"].wait(0.05):
            continue


def _mask_secrets(value, key: str = ""):
    """运行记录里脱敏 api_key/token 等敏感字段。"""
    if isinstance(value, dict):
        return {k: _mask_secrets(v, str(k)) for k, v in value.items()}
    if isinstance(value, list):
        return [_mask_secrets(v, key) for v in value]
    if key.lower() in _SECRET_KEYS and value not in (None, ""):
        return "***"
    return value


def _iter_artifact_paths(value, key: str = ""):
    """从节点输出递归收集本地文件路径（输出约定字段名 path）。"""
    if isinstance(value, dict):
        for k, v in value.items():
            yield from _iter_artifact_paths(v, str(k))
    elif isinstance(value, list):
        for v in value:
            yield from _iter_artifact_paths(v, key)
    elif key == "path" and isinstance(value, str) and value.strip():
        yield value.strip()


def _archive_node_artifacts(run: dict, rec: dict, output) -> list:
    """把节点输出中的本地文件复制到 data/runs/<工作流>/<运行>/<节点>/。

    失败不抛异常，只跳过无法复制的文件，避免影响节点结果。
    """
    if "::" in str(run.get("workflow_id") or ""):
        return []  # 子画布产物已包含在父节点输出中
    root = project_root()
    dest = (root / "data" / "runs" / _safe_file_stem(run.get("workflow_id"))
            / str(run.get("run_id")) / _safe_file_stem(rec.get("id")))
    seen: set = set()
    items: list = []
    for raw in _iter_artifact_paths(output):
        try:
            src = Path(raw).expanduser()
            if not src.is_absolute():
                src = root / src
            src = src.resolve()
            src.relative_to(root)
        except (OSError, ValueError):
            continue
        if src in seen or not src.is_file():
            continue
        seen.add(src)
        target = dest / src.name
        index = 2
        while target.exists():
            target = dest / f"{src.stem}-{index}{src.suffix}"
            index += 1
        try:
            dest.mkdir(parents=True, exist_ok=True)
            shutil.copy2(src, target)
            size = target.stat().st_size
        except OSError:
            continue
        try:
            source = src.relative_to(root).as_posix()
        except ValueError:
            source = str(src)
        items.append({
            "name": target.name,
            "path": str(target),
            "dir": str(dest),
            "source": source,
            "size": size,
        })
    return items


def _release_browser_sessions(workflow_id: str) -> None:
    """释放子流程（loop/batch/async）创建的浏览器会话，主流程会话保留给预览面板。"""
    if sys.platform != "win32" or "::" not in workflow_id:
        return
    try:
        from . import native_browser

        tab_id = f"wf::{workflow_id}"
        for session in native_browser.list_sessions():
            if str(session.get("tab_id") or "") == tab_id:
                native_browser.release_session(tab_id)
                break
    except Exception:  # noqa: BLE001 —— 释放失败不影响运行结果
        pass

# 节点类型默认超时（秒）：data.timeout 优先；delay 用自身 seconds 控制等待
_NODE_DEFAULT_TIMEOUT = {
    "start": 5.0, "end": 5.0,
    "tool": 60.0, "command": 120.0, "http": 30.0,
    "code": 60.0, "async_task": 60.0, "llm": 120.0,
    "plugin": 120.0, "agent": 60.0, "workflow": 600.0,
    "image_ai": 180.0, "video_ai": 600.0, "audio_ai": 180.0,
    "browser_open": 30.0, "browser_wait": 30.0, "browser_click": 30.0,
    "browser_input": 30.0, "browser_extract": 30.0, "browser_js": 30.0,
    "browser_screenshot": 30.0,
}
_MAX_DELAY_SECONDS = 3600.0
_VAR_RE = re.compile(r"\$\{([^}]+)\}")


def _float_or(value, default: float) -> float:
    try:
        return float(value)
    except (TypeError, ValueError):
        return default


def _node_timeout(ntype: str, data: dict) -> float:
    """节点超时：data.timeout（秒）优先，否则按类型默认值。"""
    default = _NODE_DEFAULT_TIMEOUT.get(ntype, 120.0)
    raw = data.get("timeout")
    if raw is None or raw == "":
        return default
    value = _float_or(raw, default)
    return value if value > 0 else default


def _stringify(value) -> str:
    """变量值转字符串：字符串原样，容器走 JSON，其余 str()。"""
    if isinstance(value, str):
        return value
    if isinstance(value, (dict, list)):
        return json.dumps(value, ensure_ascii=False)
    return str(value)


def _coerce_variable_value(vtype, raw):
    """按声明类型把变量值转成运行时 Python 值。

    与代码节点入参转换保持一致：integer/number 解析失败为 0，boolean 按
    true/1/yes/y/on 判定，object/array 解析失败为空容器；array<T> 元素不二次强转。
    """
    t = str(vtype or "string").strip().lower()
    if t == "object":
        if isinstance(raw, dict):
            return copy.deepcopy(raw)
        if isinstance(raw, list):
            return {}
        text = _stringify(raw).strip()
        if not text:
            return {}
        try:
            parsed = json.loads(text)
        except (TypeError, ValueError):
            return {}
        return parsed if isinstance(parsed, dict) else {}
    if t.startswith("array"):
        if isinstance(raw, list):
            return copy.deepcopy(raw)
        if isinstance(raw, dict):
            return []
        text = _stringify(raw).strip()
        if not text:
            return []
        try:
            parsed = json.loads(text)
        except (TypeError, ValueError):
            return []
        return parsed if isinstance(parsed, list) else []
    text = "" if raw is None else _stringify(raw)
    if t in ("integer", "int"):
        try:
            return int(float(text)) if text.strip() else 0
        except (TypeError, ValueError):
            return 0
    if t in ("number", "float"):
        try:
            return float(text) if text.strip() else 0
        except (TypeError, ValueError):
            return 0
    if t in ("boolean", "bool"):
        return text.strip().lower() in ("1", "true", "yes", "y", "on")
    return text


def _scope_initial_variables(workflow: dict) -> dict:
    """装载运行期作用域变量：global（每次重新读盘）+ local（工作流顶层 variables）。"""
    global_map: dict = {}
    try:
        items = global_variable_service.list_variables()
    except Exception:  # noqa: BLE001 —— 全局配置异常不能阻断运行
        items = []
    for item in items:
        if not isinstance(item, dict):
            continue
        name = str(item.get("name") or "").strip()
        if name:
            global_map[name] = _coerce_variable_value(
                item.get("type"), item.get("value"))
    local_map: dict = {}
    raw = workflow.get("variables")
    if isinstance(raw, list):
        for item in raw:
            if not isinstance(item, dict):
                continue
            name = str(item.get("name") or "").strip()
            if name:
                local_map[name] = _coerce_variable_value(
                    item.get("type"), item.get("value"))
    return {"global": global_map, "local": local_map}


def _workflow_start_inputs(workflow: dict) -> dict:
    """收集目标工作流所有开始节点的输入声明（按变量名去重，保留首个声明）。

    返回 {name: {"type", "required", "value"}}；value 为目标开始节点自身默认值。
    """
    decls: dict = {}
    for n in (workflow.get("nodes") or []):
        if not (isinstance(n, dict) and n.get("type") == "start"):
            continue
        data = n.get("data") if isinstance(n.get("data"), dict) else {}
        for v in data.get("variables") or []:
            if not isinstance(v, dict):
                continue
            name = str(v.get("name") or "").strip()
            if not name or name in decls:
                continue
            decls[name] = {
                "type": str(v.get("type") or "string"),
                "required": bool(v.get("required")),
                "value": v.get("value", ""),
            }
    return decls


def _call_value_empty(value) -> bool:
    """工作流/结束节点的值是否视为空（None 或纯空白字符串）。"""
    return value is None or (isinstance(value, str) and not value.strip())


def _resolve_raw(ref: str, variables: dict):
    """解析 ${nodeId.field} 并返回原始值（不转字符串），供选择器等需要类型的地方使用。"""
    ref = (ref or "").strip()
    if "." in ref:
        nid, field = ref.split(".", 1)
    else:
        nid, field = ref, ""
    if nid not in variables:
        raise WorkflowError("VAR_NOT_FOUND", f"变量 ${{{ref}}} 引用的节点不存在：{nid}")
    value = variables[nid]
    if field:
        for part in field.split("."):
            if isinstance(value, dict) and part in value:
                value = value[part]
            elif isinstance(value, list) and part.isdigit() and int(part) < len(value):
                value = value[int(part)]
            else:
                raise WorkflowError(
                    "VAR_NOT_FOUND", f"变量 ${{{ref}}} 的字段不存在：{field}")
    return value


def _resolve_var(ref: str, variables: dict) -> str:
    """解析 ${nodeId.field}（field 支持 a.b 嵌套），缺失时抛 VAR_NOT_FOUND。"""
    return _stringify(_resolve_raw(ref, variables))


def _interpolate(value, variables: dict, *, strict: bool = True):
    """递归替换 ${nodeId.field}；$${...} 为字面量；strict=False 时未知变量保持原样。"""
    if isinstance(value, str):
        marker = "\x00DB_DOLLAR\x00"
        text = value.replace("$${", marker + "{")

        def _replace(m):
            try:
                return _resolve_var(m.group(1), variables)
            except WorkflowError:
                if strict:
                    raise
                return m.group(0)

        text = _VAR_RE.sub(_replace, text)
        return text.replace(marker, "$")
    if isinstance(value, dict):
        return {k: _interpolate(v, variables, strict=strict) for k, v in value.items()}
    if isinstance(value, list):
        return [_interpolate(v, variables, strict=strict) for v in value]
    return value


def _resolve_call_value(raw, variables: dict):
    """工作流节点/结束节点的取值：整段 ${...} 保留原始类型，混合文本插值，字面量保持字符串。"""
    if isinstance(raw, (dict, list)):
        return copy.deepcopy(raw)
    s = "" if raw is None else _stringify(raw)
    m = re.fullmatch(r"\$\{([^}]+)\}", s.strip())
    if m:
        return _resolve_raw(m.group(1), variables)
    if "${" in s:
        return _interpolate(s, variables, strict=True)
    return s


def _emit_event(emit, event: str, payload: dict) -> None:
    if emit is None:
        return
    try:
        emit(event, payload)
    except Exception:  # noqa: BLE001 —— 事件推送失败不能影响执行
        pass


def _node_snapshot(rec: dict) -> dict:
    return {
        "id": rec["id"],
        "type": rec["type"],
        "status": rec["status"],
        "input": copy.deepcopy(rec.get("input")),
        "output": copy.deepcopy(rec.get("output")),
        "error": copy.deepcopy(rec.get("error")),
        "logs": list(rec.get("logs") or []),
        "started_at": rec.get("started_at"),
        "finished_at": rec.get("finished_at"),
        "artifacts": copy.deepcopy(rec.get("artifacts") or []),
        "log_path": rec.get("log_path") or "",
    }


def _emit_node(emit, run: dict, rec: dict) -> None:
    _emit_event(emit, "workflow.node.updated", {
        "run_id": run["run_id"],
        "workflow_id": run["workflow_id"],
        "node": _node_snapshot(rec),
    })
    _persist_run_state(run)


def _kill_process(proc) -> None:
    """终止进程；Windows 下连同子进程树一起结束，避免孙进程残留。"""
    try:
        if os.name == "nt":
            subprocess.run(
                ["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                timeout=5,
            )
        else:
            proc.kill()
    except Exception:  # noqa: BLE001
        try:
            proc.kill()
        except Exception:  # noqa: BLE001
            pass
    try:
        proc.wait(timeout=2)
    except Exception:  # noqa: BLE001
        pass


def _python_exe() -> str:
    """代码节点使用的 Python 解释器；打包环境回退到 PATH 中的 python。"""
    if not getattr(sys, "frozen", False):
        return sys.executable
    for name in ("python.exe", "python3.exe", "python", "python3"):
        found = shutil.which(name)
        if found:
            return found
    raise WorkflowError(
        "NODE_CODE_FAILED",
        "当前为打包运行环境，未找到可用的 Python 解释器；请安装 Python 并加入 PATH")


def _subprocess_env() -> dict:
    env = os.environ.copy()
    env["PYTHONIOENCODING"] = "utf-8"
    env["PYTHONUTF8"] = "1"
    return env


def _run_command(data: dict, timeout: float, cancel_event: threading.Event) -> dict:
    """命令节点：Popen + 两个读取线程，超时/取消时 kill。"""
    command = str(data.get("command") or "").strip()
    if not command:
        raise WorkflowError("NODE_COMMAND_FAILED", "命令为空")
    cwd = str(data.get("cwd") or "").strip() or None
    if cwd and not os.path.isdir(cwd):
        raise WorkflowError("NODE_COMMAND_FAILED", f"工作目录不存在：{cwd}")
    popen_kw = {}
    if os.name == "nt":
        popen_kw["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        # 统一控制台输出编码，避免中文 Windows 下 cp936 输出被按 UTF-8 解码成乱码
        command = "chcp 65001>nul & " + command
    try:
        proc = subprocess.Popen(
            command, shell=True, cwd=cwd,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, encoding="utf-8", errors="replace",
            env=_subprocess_env(), **popen_kw)
    except OSError as e:
        raise WorkflowError("NODE_COMMAND_FAILED", f"命令启动失败：{e}")

    out_chunks: list[str] = []
    err_chunks: list[str] = []

    def _reader(stream, sink: list) -> None:
        try:
            for line in stream:
                sink.append(line)
        except Exception:  # noqa: BLE001
            pass
        finally:
            try:
                stream.close()
            except Exception:  # noqa: BLE001
                pass

    t_out = threading.Thread(target=_reader, args=(proc.stdout, out_chunks), daemon=True)
    t_err = threading.Thread(target=_reader, args=(proc.stderr, err_chunks), daemon=True)
    t_out.start()
    t_err.start()

    deadline = time.monotonic() + timeout
    timed_out = False
    cancelled = False
    while True:
        try:
            proc.wait(timeout=0.1)
            break
        except subprocess.TimeoutExpired:
            if cancel_event.is_set():
                cancelled = True
                _kill_process(proc)
                break
            if time.monotonic() >= deadline:
                timed_out = True
                _kill_process(proc)
                break
    t_out.join(timeout=2)
    t_err.join(timeout=2)

    if cancelled:
        raise WorkflowError("NODE_CANCELLED", "命令节点已取消")
    rc = proc.returncode if proc.returncode is not None else 0
    output = {
        "stdout": "".join(out_chunks),
        "stderr": "".join(err_chunks),
        "exit_code": rc,
    }
    if timed_out:
        raise WorkflowError("NODE_COMMAND_FAILED", f"命令超时（{timeout:g}s）",
                            output=output)
    if rc != 0:
        tail = "".join(err_chunks).strip().splitlines()
        hint = f"：{tail[-1]}" if tail else ""
        raise WorkflowError("NODE_COMMAND_FAILED",
                            f"命令执行失败（退出码 {rc}）{hint}", output=output)
    return output


def _decode_body(raw: bytes, headers) -> str:
    ctype = ""
    try:
        ctype = str(headers.get("Content-Type") or headers.get("content-type") or "")
    except Exception:  # noqa: BLE001
        pass
    m = re.search(r"charset=([\w\-]+)", ctype, re.IGNORECASE)
    encoding = m.group(1) if m else "utf-8"
    try:
        return raw.decode(encoding, errors="replace")
    except LookupError:
        return raw.decode("utf-8", errors="replace")


def _parse_headers(raw_headers) -> dict:
    """请求头：dict 直接透传；字符串走 JSON 解析；空字符串视为 {}。"""
    if isinstance(raw_headers, dict):
        return {str(k): str(v) for k, v in raw_headers.items()}
    if isinstance(raw_headers, str):
        text = raw_headers.strip()
        if not text:
            return {}
        try:
            parsed = json.loads(text)
        except (json.JSONDecodeError, ValueError):
            raise WorkflowError("NODE_HTTP_FAILED", "请求头必须是合法 JSON 对象") from None
        if not isinstance(parsed, dict):
            raise WorkflowError("NODE_HTTP_FAILED", "请求头必须是合法 JSON 对象")
        return {str(k): str(v) for k, v in parsed.items()}
    return {}


def _validate_http_url(url: str) -> str:
    """HTTP 节点 URL 安全校验：仅 http/https，拒绝凭据与云元数据地址。"""
    try:
        parts = urllib.parse.urlsplit(url)
    except ValueError as e:
        raise WorkflowError("NODE_HTTP_FAILED", f"URL 格式非法：{e}") from None
    if parts.scheme.lower() not in ("http", "https"):
        raise WorkflowError(
            "NODE_HTTP_FAILED", f"仅支持 http/https，已拒绝协议：{parts.scheme or '(空)'}")
    host = (parts.hostname or "").strip().lower()
    if not host:
        raise WorkflowError("NODE_HTTP_FAILED", "URL 缺少主机名")
    if parts.username or parts.password:
        raise WorkflowError("NODE_HTTP_FAILED", "URL 不允许包含用户名或密码")
    if host in ("metadata.google.internal", "metadata"):
        raise WorkflowError("NODE_HTTP_FAILED", "禁止访问云元数据地址")
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        return url
    if ip.is_link_local or ip.is_multicast or ip.is_unspecified:
        raise WorkflowError("NODE_HTTP_FAILED", f"禁止访问该网络地址：{host}")
    return url


def _run_http(data: dict, timeout: float) -> dict:
    """HTTP 节点：urllib.request；HTTPError 仍返回 status/body，网络错误抛 NODE_HTTP_FAILED。"""
    url = str(data.get("url") or "").strip()
    if not url:
        raise WorkflowError("NODE_HTTP_FAILED", "URL 为空")
    url = _validate_http_url(url)
    method = str(data.get("method") or "GET").upper()
    headers = _parse_headers(data.get("headers"))
    body = data.get("body")
    payload = None
    if body is not None:
        if not isinstance(body, (bytes, bytearray)):
            if not isinstance(body, str):
                body = json.dumps(body, ensure_ascii=False)
            payload = body.encode("utf-8")
        else:
            payload = bytes(body)
        if not any(k.lower() == "content-type" for k in headers):
            headers["Content-Type"] = "text/plain; charset=utf-8"
    req = urllib.request.Request(url, data=payload, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read()
            return {
                "status": int(getattr(resp, "status", 200)),
                "headers": dict(resp.headers.items()),
                "body": _decode_body(raw, resp.headers),
            }
    except urllib.error.HTTPError as e:
        raw = e.read()
        return {
            "status": int(e.code),
            "headers": dict(e.headers.items()) if e.headers else {},
            "body": _decode_body(raw, e.headers),
        }
    except urllib.error.URLError as e:
        raise WorkflowError("NODE_HTTP_FAILED", f"HTTP 请求失败：{e.reason}")
    except (OSError, ValueError) as e:
        raise WorkflowError("NODE_HTTP_FAILED", f"HTTP 请求失败：{e}")


def _call_with_timeout(fn, timeout: float, cancel_event: threading.Event):
    """在独立线程跑 fn，按超时/取消返回错误（无法强杀的调用尽量放生）。"""
    box: dict = {}

    def _target() -> None:
        try:
            box["value"] = fn()
        except BaseException as e:  # noqa: BLE001 —— 原样带回调用线程
            box["error"] = e

    t = threading.Thread(target=_target, daemon=True)
    t.start()
    deadline = time.monotonic() + timeout
    while t.is_alive():
        if cancel_event.is_set():
            raise WorkflowError("NODE_CANCELLED", "节点已取消")
        if time.monotonic() >= deadline:
            raise WorkflowError("NODE_TIMEOUT", f"节点超时（{timeout:g}s）")
        t.join(0.05)
    if "error" in box:
        raise box["error"]
    return box.get("value")


def _run_tool_node(data: dict, timeout: float, cancel_event: threading.Event) -> dict:
    menu = str(data.get("menu") or "").strip()
    name = str(data.get("name") or "").strip()
    if not menu or not name:
        raise WorkflowError("NODE_TOOL_FAILED", "工具节点缺少 data.menu/data.name")

    def _call() -> dict:
        try:
            return execute_service.run_tool(menu, name)
        except (execute_service.ToolError, menu_service.MenuError) as e:
            raise WorkflowError(e.code or "NODE_TOOL_FAILED", e.message)

    result = _call_with_timeout(_call, timeout, cancel_event)
    return result if isinstance(result, dict) else {"ok": True, "message": str(result), "run_type": ""}


def _run_plugin_node(data: dict, timeout: float, cancel_event: threading.Event) -> dict:
    """执行本地插件工具；输入值已在运行器中完成 ${...} 插值。"""
    from . import plugin_service
    plugin_id = str(data.get("plugin_id") or "").strip()
    tool = str(data.get("tool") or "").strip()
    if not plugin_id or not tool:
        raise WorkflowError("NODE_PLUGIN_FAILED",
                            "插件节点缺少 data.plugin_id/data.tool")
    inputs = data.get("inputs") if isinstance(data.get("inputs"), dict) else {}
    try:
        result = plugin_service.run_plugin(
            plugin_id, tool, inputs, timeout=timeout, cancel_event=cancel_event)
    except plugin_service.PluginError as e:
        raise WorkflowError(e.code or "NODE_PLUGIN_FAILED", e.message) from None
    if not isinstance(result, dict):
        raise WorkflowError("NODE_PLUGIN_FAILED", "插件输出必须是 JSON 对象")
    return result


def _run_llm_node(data: dict, timeout: float) -> dict:
    """使用节点自身的模型配置做一次单轮对话，返回 content / model / usage。"""
    prompt = str(data.get("prompt") or "").strip()
    attachments = [a for a in (data.get("attachments") or [])
                   if isinstance(a, dict) and str(a.get("value") or "").strip()]
    if not prompt and not attachments:
        raise WorkflowError("NODE_LLM_PROMPT_EMPTY", "AI 对话节点未配置提示词或附件")
    raw_temp = data.get("temperature")
    raw_tokens = data.get("max_tokens")
    raw_input_tokens = data.get("max_input_tokens")
    protocol = str(data.get("protocol") or "").strip()
    if not protocol and not str(data.get("model") or "").strip():
        # 节点沿用全局模型时，也沿用该模型的协议；节点指定了其他模型则保持通用默认。
        protocol = str(llm_service.get_config().get("protocol") or "chat_completions")
    try:
        result = llm_service.chat(
            prompt,
            system_prompt=str(data.get("system_prompt") or ""),
            model=str(data.get("model") or ""),
            base_url=str(data.get("base_url") or ""),
            api_key=str(data.get("api_key") or ""),
            temperature=_float_or(raw_temp, 0.7) if raw_temp not in (None, "") else None,
            max_tokens=int(_float_or(raw_tokens, 2048)) if raw_tokens not in (None, "") else None,
            max_input_tokens=(int(_float_or(raw_input_tokens, 0))
                              if raw_input_tokens not in (None, "") else None),
            reasoning_effort=str(data.get("reasoning_effort") or ""),
            protocol=protocol,
            timeout=timeout,
            attachments=attachments,
        )
    except llm_service.LLMError as e:
        raise WorkflowError(e.code or "NODE_LLM_FAILED", e.message or str(e)) from None
    content = str(result.get("content") or "")
    if not content.strip():
        raise WorkflowError("NODE_LLM_EMPTY", "模型返回了空内容")
    return {
        "content": content,
        "model": str(result.get("model") or ""),
        "usage": result.get("usage") or {},
    }


def _run_agent_node(node: dict, data: dict, run: dict, timeout: float,
                    cancel_event: threading.Event, emit=None) -> dict:
    """执行 Agent 节点（多轮模型 + 工具调用）；错误码透传给运行记录。"""
    from . import agent_chat_service, agent_profile_service, agent_service
    node_id = str(node.get("id") or "")
    log_file = agent_service.default_log_path(
        str(run.get("workflow_id") or ""), str(run.get("run_id") or ""), node_id)
    rec = (run.get("nodes") or {}).get(node_id)
    if isinstance(rec, dict):
        rec["log_path"] = agent_service.display_log_path(log_file)
    # 绑定全局 Agent：全量继承定义配置，节点只保留自己的任务提示词
    bound_id = str(data.get("agent_id") or "").strip()
    node_prompt = str(data.get("prompt") or "")
    if bound_id:
        try:
            profile = agent_profile_service.resolve(bound_id)
        except agent_profile_service.AgentProfileError as e:
            raise WorkflowError(e.code or "AGENT_NOT_FOUND",
                                e.message or str(e)) from None
        if isinstance(rec, dict):
            rec["agent_id"] = bound_id
            rec["agent_revision"] = int(profile.get("agent_revision") or 1)
        if node_prompt.strip():
            # 绑定且 prompt 非空：把节点输入作为用户消息提交给该 Agent 的【主会话】真·接续对话；
            # 浏览器会话跟随 浏览器::Agent-<aid8>，从而读到聊天里打开的页面；无人值守用 auto 模式。
            # event_sink 转发到工作流 bus（agent.chat.* 事件自带 agent_id/request_id），
            # 让全局 Agent 页在工作流驱动期间也能实时看到执行过程。
            wf_request_id = f"wf-{run.get('run_id') or ''}-{node_id}"

            def _agent_event_sink(event, payload):
                if emit is None:
                    return
                _emit_event(emit, f"agent.chat.{event}", payload)

            try:
                final = agent_chat_service.chat(
                    bound_id, node_prompt, session_id="",
                    options={"mode": "auto"}, request_id=wf_request_id,
                    event_sink=_agent_event_sink)
            except agent_chat_service.AgentChatError as e:
                raise WorkflowError(e.code or "NODE_AGENT_FAILED",
                                    e.message or str(e)) from None
            return {
                "content": str(final.get("reply") or ""),
                "model": str(final.get("model") or ""),
                "usage": final.get("usage") or {},
                "steps": final.get("steps") or [],
                "truncated": bool(final.get("truncated")),
                "warnings": final.get("warnings") or [],
            }
        # 绑定但 prompt 为空：沿用定义配置跑一次性任务（原行为）
        data = {**profile, "prompt": node_prompt}
        timeout = max(1.0, float(profile.get("timeout") or timeout))
    try:
        result = agent_service.run_agent(
            data,
            timeout=timeout,
            cancel_event=cancel_event,
            tab_id=_browser_tab(run),
            workflow_id=str(run["workflow_id"]),
            run_id=str(run["run_id"]),
            node_id=node_id,
            log_path=log_file,
        )
    except agent_service.AgentError as e:
        raise WorkflowError(e.code or "NODE_AGENT_FAILED",
                            e.message or str(e)) from None
    if not isinstance(result, dict):
        raise WorkflowError("NODE_AGENT_FAILED", "Agent 节点输出必须是 JSON 对象")
    return result


def _run_image_node(data: dict, timeout: float) -> dict:
    try:
        return llm_service.generate_image(
            str(data.get("prompt") or ""),
            model=str(data.get("model") or ""),
            size=str(data.get("size") or "1024x1024"),
            n=int(_float_or(data.get("n"), 1)),
            base_url=str(data.get("base_url") or ""),
            api_key=str(data.get("api_key") or ""),
            timeout=timeout,
        )
    except llm_service.LLMError as e:
        raise WorkflowError(e.code or "NODE_IMAGE_FAILED", e.message or str(e)) from None


def _run_video_node(data: dict, timeout: float) -> dict:
    try:
        return llm_service.generate_video(
            str(data.get("prompt") or ""),
            model=str(data.get("model") or ""),
            size=str(data.get("size") or "1280x720"),
            seconds=int(_float_or(data.get("seconds"), 4)),
            base_url=str(data.get("base_url") or ""),
            api_key=str(data.get("api_key") or ""),
            timeout=timeout,
        )
    except llm_service.LLMError as e:
        raise WorkflowError(e.code or "NODE_VIDEO_FAILED", e.message or str(e)) from None


def _run_audio_node(data: dict, timeout: float) -> dict:
    try:
        return llm_service.generate_audio(
            str(data.get("text") or ""),
            voice=str(data.get("voice") or "alloy"),
            fmt=str(data.get("format") or "mp3"),
            model=str(data.get("model") or ""),
            base_url=str(data.get("base_url") or ""),
            api_key=str(data.get("api_key") or ""),
            timeout=timeout,
        )
    except llm_service.LLMError as e:
        raise WorkflowError(e.code or "NODE_AUDIO_FAILED", e.message or str(e)) from None


def _run_delay(data: dict, cancel_event: threading.Event) -> dict:
    seconds = _float_or(data.get("seconds", 1), 1.0)
    seconds = max(0.0, min(seconds, _MAX_DELAY_SECONDS))
    if cancel_event.wait(seconds):
        raise WorkflowError("NODE_CANCELLED", "延时节点已取消")
    return {}


# ---- 浏览器节点（驱动内置原生 WebView2，仅 Windows）----
_BROWSER_NODE_TYPES = {
    "browser_open", "browser_wait", "browser_click", "browser_input",
    "browser_extract", "browser_js", "browser_screenshot",
}


def _safe_file_stem(value) -> str:
    """节点 id → 安全文件名（防目录穿越，保留字母数字下划线连字符）。"""
    stem = _FILE_STEM_RE.sub("_", str(value or "")).strip("_")
    return stem or "node"


def _browser_guard() -> None:
    if sys.platform != "win32":
        raise WorkflowError("BROWSER_UNSUPPORTED", "浏览器节点仅支持 Windows")


def _browser_tab(run: dict) -> str:
    """工作流浏览器标签键；若工作流内 Agent 节点绑定了非 shared profile，追加 ·<profile_id> 后缀。

    背景：工作流里的浏览器节点（browser_open 等）共用一个标签键。当工作流引用了
    绑定 profile 的 Agent 时，浏览器操作需落在正确的 profile，因此追加后缀区分。

    工作流节点调用视作内联展开：子运行携带 browser_workflow_id 指向根画布，浏览器
    节点复用根画布自己的会话（与根画布直接放 browser 节点同一上下文）。
    """
    wid = str(run.get("browser_workflow_id") or run.get("workflow_id") or "")
    base = f"wf::{wid}"
    # 解析工作流数据里的 Agent 节点，取第一个非 shared 的 browser_profile_id
    try:
        data = run.get("data") or {}
        nodes = data.get("nodes") or []
        for node in nodes:
            if not isinstance(node, dict) or node.get("type") != "agent":
                continue
            node_data = node.get("data") if isinstance(node.get("data"), dict) else {}
            agent_id = str(node_data.get("agent_id", ""))
            if not agent_id:
                continue
            # 延迟导入，避免循环引用
            from . import agent_profile_service, browser_profile_service
            try:
                doc = agent_profile_service.get_agent(agent_id)
                bp = str(doc.get("browser_profile_id", "")).strip()
                # 仅对有效且非 shared 的 profile 追加后缀
                if bp and bp != "shared" and browser_profile_service.validate_profile_id(bp):
                    return f"{base}·{bp}"
            except Exception:
                continue
    except Exception:
        pass
    # 未找到任何非 shared profile，返回 base（兼容现状）
    return base


def _browser_ctx(**ctx) -> str:
    return ", ".join(f"{k}={v}" for k, v in ctx.items() if v not in (None, ""))


def _browser_call(fn, action: str, tab_id: str, **ctx):
    """调用自动化 API，把错误收敛为 WorkflowError 并附上 tab/selector/url 上下文。"""
    try:
        return fn()
    except WorkflowError:
        raise
    except browser_automation.BrowserAutomationError as e:
        detail = _browser_ctx(tab=tab_id, **ctx)
        message = f"{e.message}（{detail}）" if detail else e.message
        raise WorkflowError(e.code or "NODE_BROWSER_FAILED", message) from None
    except Exception as e:  # noqa: BLE001 —— 任何异常都收敛为节点失败
        detail = _browser_ctx(tab=tab_id, **ctx)
        message = f"{action}失败：{e}" + (f"（{detail}）" if detail else "")
        raise WorkflowError("NODE_BROWSER_FAILED", message) from None


def _browser_required(data: dict, key: str, tab_id: str) -> str:
    value = str(data.get(key) or "").strip()
    if not value:
        raise WorkflowError(
            "NODE_BROWSER_FAILED", f"浏览器节点缺少 {key}（tab={tab_id}）")
    return value


def _run_browser_open(node: dict, data: dict, run: dict, timeout: float, tab_id: str) -> dict:
    url = _browser_required(data, "url", tab_id)
    _browser_call(lambda: browser_automation.ensure_session(tab_id, url),
                  "创建浏览器会话", tab_id, url=url)
    info = _browser_call(
        lambda: browser_automation.navigate(
            tab_id, url, timeout=timeout, cancel_event=run["cancel_event"]),
        "打开网页", tab_id, url=url)
    if not isinstance(info, dict):
        info = {}
    return {"url": str(info.get("url") or url), "title": str(info.get("title") or "")}


def _run_browser_wait(node: dict, data: dict, run: dict, timeout: float, tab_id: str) -> dict:
    selector = _browser_required(data, "selector", tab_id)
    visible = data.get("visible")
    visible = True if visible is None else bool(visible)
    _browser_call(
        lambda: browser_automation.wait_element(
            tab_id, selector, timeout=timeout, visible=visible,
            cancel_event=run["cancel_event"]),
        "等待元素", tab_id, selector=selector)
    return {"found": True, "selector": selector}


def _run_browser_click(node: dict, data: dict, run: dict, timeout: float, tab_id: str) -> dict:
    selector = _browser_required(data, "selector", tab_id)
    use_cdp = bool(data.get("use_cdp", False))
    _browser_call(
        lambda: browser_automation.click(
            tab_id, selector, use_cdp=use_cdp, timeout=timeout,
            cancel_event=run["cancel_event"]),
        "点击元素", tab_id, selector=selector)
    return {"ok": True}


def _run_browser_input(node: dict, data: dict, run: dict, timeout: float, tab_id: str) -> dict:
    selector = _browser_required(data, "selector", tab_id)
    text = data.get("text")
    text = "" if text is None else str(text)
    _browser_call(
        lambda: browser_automation.type_text(
            tab_id, selector, text, timeout=timeout,
            cancel_event=run["cancel_event"]),
        "输入文本", tab_id, selector=selector)
    return {"ok": True}


def _run_browser_extract(node: dict, data: dict, run: dict, timeout: float, tab_id: str) -> dict:
    selector = _browser_required(data, "selector", tab_id)
    mode = str(data.get("mode") or "text").strip().lower()
    attr = str(data.get("attr") or "").strip()
    if mode not in ("text", "attr", "html"):
        raise WorkflowError(
            "NODE_BROWSER_FAILED",
            f"提取模式无效：{mode!r}（tab={tab_id}, selector={selector}）")
    if mode == "attr" and not attr:
        raise WorkflowError(
            "NODE_BROWSER_FAILED",
            f"属性提取缺少 attr（tab={tab_id}, selector={selector}）")
    result = _browser_call(
        lambda: browser_automation.extract(
            tab_id, selector, mode=mode, attr=attr, timeout=timeout),
        "提取元素", tab_id, selector=selector)
    value = result.get("value") if isinstance(result, dict) else result
    return {"value": value}


def _run_browser_js(node: dict, data: dict, run: dict, timeout: float, tab_id: str) -> dict:
    script = _browser_required(data, "script", tab_id)
    result = _browser_call(
        lambda: browser_automation.eval_js(tab_id, script, timeout=timeout),
        "执行 JS", tab_id)
    return {"result": result}


def _run_browser_screenshot(node: dict, data: dict, run: dict, timeout: float, tab_id: str) -> dict:
    # 子流程 workflow_id 含 "::"，必须清洗后再拼路径（Windows 不允许冒号）
    workflow_id = _safe_file_stem(run["workflow_id"])
    run_id = str(run["run_id"])
    filename = f"{_safe_file_stem(node.get('id'))}.png"
    rel = Path("data") / "workflows" / "screenshots" / workflow_id / run_id / filename
    target = project_root() / rel
    target.parent.mkdir(parents=True, exist_ok=True)
    full_page = bool(data.get("full_page", False))
    _browser_call(
        lambda: browser_automation.screenshot(
            tab_id, str(target), timeout=timeout, full_page=full_page),
        "页面截图", tab_id)
    return {
        "path": str(target),
        "relative_path": rel.as_posix(),
        "filename": filename,
        "note": "截图已保存到绝对路径，可直接使用",
    }


_BROWSER_HANDLERS = {
    "browser_open": _run_browser_open,
    "browser_wait": _run_browser_wait,
    "browser_click": _run_browser_click,
    "browser_input": _run_browser_input,
    "browser_extract": _run_browser_extract,
    "browser_js": _run_browser_js,
    "browser_screenshot": _run_browser_screenshot,
}


def _start_output(data: dict) -> dict:
    """开始节点输出：声明变量名 → 值（运行参数已回填到 data.variables[].value）。"""
    out: dict = {}
    items = data.get("variables")
    if isinstance(items, list):
        for v in items:
            if not isinstance(v, dict):
                continue
            name = str(v.get("name") or "").strip()
            if name:
                out[name] = v.get("value", "")
    return out


def _end_output(data: dict, variables: dict) -> dict:
    """结束节点输出：返回变量映射 / 返回文本。

    返回文本仍按字符串插值；返回变量值整段 ${...} 保留原始类型（BREAKING：
    对象/数组不再转 JSON 字符串），混合文本插值，字面量保持字符串。
    """
    mode = str(data.get("return_mode") or "vars").strip().lower()
    if mode == "text":
        return {"text": _interpolate(str(data.get("return_text") or ""), variables)}
    out: dict = {}
    items = data.get("return_items")
    if isinstance(items, list):
        for it in items:
            if not isinstance(it, dict):
                continue
            name = str(it.get("name") or "").strip()
            if name:
                out[name] = _resolve_call_value(it.get("value"), variables)
    return out


def _subgraph(data: dict) -> tuple[list, list]:
    body = data.get("body")
    if not isinstance(body, dict):
        return [], []
    nodes = [n for n in (body.get("nodes") or [])
             if isinstance(n, dict) and isinstance(n.get("id"), str)]
    edges = [e for e in (body.get("edges") or []) if isinstance(e, dict)]
    return nodes, edges


def _new_sub_run(workflow_id: str, nodes: list, edges: list, variables: dict,
                 cancel_event, pause_ctl=None) -> tuple[dict, dict, list[str]]:
    wf = {"id": workflow_id, "nodes": nodes, "edges": edges}
    order = _topo_order(wf)
    types = {str(n.get("id")): str(n.get("type") or "") for n in nodes}
    run = {
        "run_id": uuid.uuid4().hex,
        "workflow_id": workflow_id,
        "status": "running",
        "started_at": _now(),
        "finished_at": None,
        "nodes": {
            nid: {"id": nid, "type": types.get(nid, ""), "status": "pending",
                  "input": None, "output": None, "error": None, "logs": [],
                  "started_at": None, "finished_at": None}
            for nid in order
        },
        "variables": variables,
        "branches": {},
        "async_tasks": {},
        "async_threads": [],
        "lock": threading.RLock(),
        "cancel_event": cancel_event,
        "pause_ctl": pause_ctl,
    }
    return run, wf, order


def _subgraph_outputs(sub: dict) -> dict:
    return {nid: rec.get("output")
            for nid, rec in sub["nodes"].items()
            if rec.get("status") == "success"}


def _run_subgraph(run: dict, data: dict, extra: dict, label: str) -> dict:
    """执行节点 data.body 内的子画布，loop/batch/async 共用。"""
    nodes, edges = _subgraph(data)
    if not nodes:
        return {}
    with run["lock"]:
        base = copy.deepcopy(run.get("variables") or {})
    base.update(extra)
    sub_run, wf, order = _new_sub_run(
        f"{run['workflow_id']}::{label}", nodes, edges, base, run["cancel_event"],
        pause_ctl=run.get("pause_ctl"))
    # 循环/批处理/异步子画布必须继承父运行的调用链，避免绕过循环保护
    sub_run["call_stack"] = list(run.get("call_stack") or [])
    _execute_run(sub_run, wf, order, None)
    if sub_run["status"] != "success":
        failed = next(
            (r for r in sub_run["nodes"].values() if r["status"] == "failed"), None)
        detail = ""
        if failed and failed.get("error"):
            detail = f"{failed['error'].get('code')} {failed['error'].get('message')}"
        raise WorkflowError("SUBFLOW_FAILED", f"{label} 执行失败：{detail or sub_run['status']}")
    return _subgraph_outputs(sub_run)


def _as_items(value) -> list:
    """循环/批处理的输入数组：数组直接使用，JSON 字符串解析，其余按逗号分隔。"""
    if isinstance(value, list):
        return value
    if isinstance(value, tuple):
        return list(value)
    if isinstance(value, str):
        s = value.strip()
        if not s:
            return []
        try:
            parsed = json.loads(s)
            if isinstance(parsed, list):
                return parsed
        except Exception:  # noqa: BLE001 —— 非 JSON 时按逗号分隔
            pass
        return [x.strip() for x in s.split(",") if x.strip()]
    if value is None:
        return []
    return [value]


def _run_loop_node(data: dict, run: dict) -> dict:
    """循环节点：数组 / 指定次数 / 无限循环（无限循环受安全上限约束）。"""
    loop_type = str(data.get("loop_type") or "array").strip().lower()
    limit = min(max(1, int(_float_or(data.get("max_iterations"), 100))),
                _MAX_LOOP_ITERATIONS)
    items: list = []
    if loop_type == "count":
        total = max(0, int(_float_or(data.get("count"), 1)))
        if total > limit:
            raise WorkflowError("NODE_LOOP_LIMIT", f"循环次数超过上限 {limit}")
    elif loop_type == "infinite":
        total = limit
    else:
        loop_type = "array"
        items = _as_items(data.get("items"))
        total = len(items)
        if total > limit:
            raise WorkflowError("NODE_LOOP_LIMIT", f"循环次数超过上限 {limit}")
    results = []
    for i in range(total):
        if run["cancel_event"].is_set():
            raise WorkflowError("NODE_CANCELLED", "循环已取消")
        # 数组模式取元素；次数 / 无限模式用当前序号作为 item
        item = items[i] if loop_type == "array" else i
        results.append(_run_subgraph(run, data, {
            "loop": {"index": i, "item": item, "length": total, "type": loop_type},
        }, "loop"))
    return {
        "count": len(results),
        "results": results,
        "last": results[-1] if results else {},
    }


def _run_batch_node(data: dict, run: dict) -> dict:
    items = _as_items(data.get("items"))
    if len(items) > _MAX_BATCH_ITEMS:
        raise WorkflowError("NODE_BATCH_LIMIT", f"批处理项数超过系统上限 {_MAX_BATCH_ITEMS}")
    concurrency = min(
        max(1, int(_float_or(data.get("concurrency"), 3))),
        _MAX_BATCH_CONCURRENCY,
        max(1, len(items)),
    )
    results: list = [None] * len(items)

    def _work(i: int):
        if run["cancel_event"].is_set():
            raise WorkflowError("NODE_CANCELLED", "批处理已取消")
        return i, _run_subgraph(run, data, {
            "batch": {"index": i, "item": items[i], "length": len(items)},
        }, f"batch{i}")

    if items:
        pool = ThreadPoolExecutor(max_workers=concurrency)
        futures = [pool.submit(_work, i) for i in range(len(items))]
        try:
            for future in as_completed(futures):
                i, out = future.result()
                results[i] = out
        except Exception:
            for future in futures:
                future.cancel()
            raise
        finally:
            pool.shutdown(wait=False, cancel_futures=True)
    return {
        "count": len(items),
        "results": results,
        "last": results[-1] if results else {},
    }


def _run_aggregate_node(data: dict) -> dict:
    out: dict = {}
    for it in data.get("items") or []:
        if not isinstance(it, dict):
            continue
        name = str(it.get("name") or "").strip()
        if name:
            out[name] = it.get("value", "")
    return out


def _run_async_node(node: dict, data: dict, run: dict) -> dict:
    task_id = uuid.uuid4().hex[:12]
    try:
        timeout = max(1.0, min(float(data.get("timeout") or 60.0), 3600.0))
    except (TypeError, ValueError):
        timeout = 60.0
    entry = {
        "task_id": task_id,
        "node_id": str(node.get("id") or ""),
        "status": "running",
        "timeout": timeout,
        "thread": None,
        "result": None,
        "error": None,
        "abandoned": False,
    }
    with run["lock"]:
        run.setdefault("async_tasks", {})[task_id] = entry

    def _work() -> None:
        try:
            result = _run_subgraph(run, data, {"async": {"task_id": task_id}},
                                   f"async{task_id}")
        except WorkflowError as e:
            with run["lock"]:
                if entry.get("abandoned"):
                    return
                entry["status"] = "failed"
                entry["error"] = {"code": e.code, "message": e.message}
            return
        except Exception as e:  # noqa: BLE001 —— 异步失败要回传，不能吞掉
            with run["lock"]:
                if entry.get("abandoned"):
                    return
                entry["status"] = "failed"
                entry["error"] = {"code": "NODE_FAILED", "message": str(e)}
            return
        with run["lock"]:
            if entry.get("abandoned"):
                return
            entry["status"] = "success"
            entry["result"] = result

    thread = threading.Thread(target=_work, name=f"wf-async-{task_id}", daemon=True)
    entry["thread"] = thread
    with run["lock"]:
        run.setdefault("async_threads", []).append(thread)
    thread.start()
    return {"task_id": task_id, "status": "running"}


def _finish_async_tasks(run: dict, emit) -> bool:
    """等待异步分支并回写结果；返回是否存在失败/超时的异步任务。"""
    failed = False
    for _task_id, entry in list((run.get("async_tasks") or {}).items()):
        thread = entry.get("thread")
        if thread is not None:
            thread.join(timeout=float(entry.get("timeout") or 60.0))
        with run["lock"]:
            if thread is not None and thread.is_alive():
                entry["abandoned"] = True
                entry["status"] = "failed"
                entry["error"] = {
                    "code": "NODE_TIMEOUT",
                    "message": f"异步任务超时（{entry.get('timeout', 60):g}s）",
                }
            status = str(entry.get("status") or "running")
            rec = run["nodes"].get(entry.get("node_id"))
            if rec is not None:
                output = {"task_id": entry.get("task_id"), "status": status}
                if status == "success":
                    output["result"] = entry.get("result")
                    rec["status"] = "success"
                    rec["logs"].append("异步任务完成")
                else:
                    rec["status"] = "failed"
                    rec["error"] = entry.get("error") or {
                        "code": "NODE_FAILED", "message": "异步任务失败"}
                    rec["logs"].append(
                        f"异步任务失败：{rec['error']['code']} {rec['error']['message']}")
                    failed = True
                rec["output"] = output
                rec["artifacts"] = _archive_node_artifacts(run, rec, output)
                rec["finished_at"] = _now()
        if rec is not None:
            _emit_node(emit, run, rec)
    return failed


_IF_NUM_OPS = {">", ">=", "<", "<="}


def _if_operand(raw, variables: dict):
    """选择器操作数：整段 ${...} 还原为原始类型；混合文本先插值再按字面量解析。"""
    s = str(raw if raw is not None else "").strip()
    m = re.fullmatch(r"\$\{([^}]+)\}", s)
    if m:
        return _resolve_raw(m.group(1), variables)
    if not s:
        return ""
    if "${" in s:
        s = _interpolate(s, variables)
    try:
        return json.loads(s)
    except Exception:  # noqa: BLE001
        return s


def _compare(left, op: str, right) -> bool:
    if op in _IF_NUM_OPS:
        try:
            lv, rv = float(left), float(right)
        except (TypeError, ValueError):
            lv, rv = str(left), str(right)
        return {">": lv > rv, ">=": lv >= rv, "<": lv < rv, "<=": lv <= rv}[op]
    if op == "!=":
        return not (left == right or str(left) == str(right))
    if op == "contains":
        if isinstance(left, dict):
            keys = [str(k) for k in left.keys()]
            if isinstance(right, str):
                return right in left or right in keys
            return str(right) in keys or str(right) in str(left)
        if isinstance(left, list):
            return right in left or str(right) in [str(x) for x in left]
        return str(right) in str(left)
    if op == "not_contains":
        return not _compare(left, "contains", right)
    if op == "empty":
        return left is None or left == "" or (isinstance(left, (list, dict)) and len(left) == 0)
    if op == "not_empty":
        return not _compare(left, "empty", right)
    return left == right or str(left) == str(right)


def _run_if_node(node: dict, data: dict, run: dict) -> dict:
    op = str(data.get("operator") or "==")
    left = _if_operand(data.get("left"), run["variables"])
    right = _if_operand(data.get("right"), run["variables"])
    result = _compare(left, op, right)
    branch = "true" if result else "false"
    run.setdefault("branches", {})[str(node.get("id"))] = branch
    return {"result": result, "branch": branch}


def _run_error_node(node: dict, data: dict, run: dict) -> dict:
    """异常分支：直接上游有失败节点则走 error 出口，否则走 ok 出口；节点自身恒为成功。

    与 IF 选择器同构，把"命中"依据从布尔条件换成"上游是否报错"。捕获到的失败
    信息随输出落盘，便于下游兜底链路取用。
    """
    node_id = str(node.get("id") or "")
    upstream: list[str] = []
    for e in (run.get("workflow") or {}).get("edges") or []:
        if isinstance(e, dict) and str(e.get("target") or "") == node_id:
            upstream.append(str(e.get("source") or ""))
    failed_src = [
        s for s in upstream if run["nodes"].get(s, {}).get("status") == "failed"
    ]
    branch = "error" if failed_src else "ok"
    run.setdefault("branches", {})[node_id] = branch
    err = None
    if failed_src:
        err = run["nodes"].get(failed_src[0], {}).get("error")
    return {
        "branch": branch,
        "failed_node": failed_src[0] if failed_src else None,
        "error": err,
    }


_CODE_RESULT_MARKER = "__DBRESULT__"

# 代码节点主函数约定（对齐 coze）：JS `async function main()` / Python `def main()`
_MAIN_JS_RE = re.compile(r"\b(?:async\s+)?function\s+main\s*\(")
_MAIN_PY_RE = re.compile(r"^(?:async\s+)?def\s+main\s*\(", re.M)


def _coerce_code_value(value, vtype: str):
    """按变量声明的类型把输入值转成合适的 Python 类型（保证可 JSON 序列化）。"""
    t = (vtype or "string").strip().lower()
    if isinstance(value, (dict, list, bool, int, float)):
        return value
    s = "" if value is None else str(value)
    if t in ("integer", "int"):
        try:
            return int(float(s)) if s.strip() else 0
        except (TypeError, ValueError):
            return 0
    if t in ("number", "float"):
        try:
            return float(s) if s.strip() else 0
        except (TypeError, ValueError):
            return 0
    if t in ("boolean", "bool"):
        return s.strip().lower() in ("1", "true", "yes", "y", "on")
    if t.startswith("file"):
        return s
    if t.startswith("array"):
        if not s.strip():
            return []
        try:
            parsed = json.loads(s)
        except ValueError:
            return []
        return parsed if isinstance(parsed, list) else []
    if t == "object":
        if not s.strip():
            return {}
        try:
            parsed = json.loads(s)
        except ValueError:
            return {}
        return parsed if isinstance(parsed, dict) else {}
    if t in ("time", "date", "datetime"):
        return s
    return s


def _code_input_params(data: dict) -> dict:
    """代码节点入参：input_vars（已插值）→ {name: value}，作为代码里的 params。"""
    params: dict = {}
    raw = data.get("input_vars")
    if not isinstance(raw, (list, tuple)):
        return params
    for item in raw:
        if not isinstance(item, dict):
            continue
        name = str(item.get("name") or "").strip()
        if not name:
            continue
        params[name] = _coerce_code_value(item.get("value", ""), str(item.get("type") or "string"))
    return params


def _code_main_footer(params: dict, language: str) -> str:
    """追加到用户代码末尾：注入 params 全局变量，调用 main() 并打印其返回值。"""
    literal = json.dumps(params, ensure_ascii=False)
    if language in ("js", "javascript", "node"):
        return (
            "globalThis.params = " + literal + ";\n"
            "(async () => {\n"
            "  const __db_ret__ = await main();\n"
            "  console.log('" + _CODE_RESULT_MARKER + "' + JSON.stringify(__db_ret__ ?? null));\n"
            "})().catch((e) => { console.error(e && e.stack ? e.stack : e); process.exit(1); });\n"
        )
    return (
        "import json as __db_json__\n"
        "import sys as __db_sys__\n"
        "import inspect as __db_inspect__\n"
        "import asyncio as __db_asyncio__\n"
        "class __DbParams__(dict):\n"
        "    def __getattr__(self, k):\n"
        "        try:\n"
        "            return self[k]\n"
        "        except KeyError:\n"
        "            raise AttributeError(k)\n"
        "params = __DbParams__(" + literal + ")\n"
        "__db_ret__ = main()\n"
        "if __db_inspect__.iscoroutine(__db_ret__):\n"
        "    __db_ret__ = __db_asyncio__.run(__db_ret__)\n"
        "__db_sys__.stdout.write('\\n" + _CODE_RESULT_MARKER + "' + __db_json__.dumps(__db_ret__, ensure_ascii=False, default=str))\n"
    )


def _code_output_rows(data: dict) -> list[tuple[str, str]]:
    """代码节点声明的输出变量 (name, expr)；expr 由调用方完成 ${} 插值。"""
    rows: list[tuple[str, str]] = []
    raw = data.get("output_vars")
    if not isinstance(raw, (list, tuple)):
        return rows
    for item in raw:
        if not isinstance(item, dict):
            continue
        name = str(item.get("name") or "").strip()
        if not name:
            continue
        expr = str(item.get("expr") or "").strip() or name
        rows.append((name, expr))
    return rows


def _code_result_footer(rows: list[tuple[str, str]], language: str) -> str:
    """生成追加到用户代码末尾、把声明变量求值并序列化为 JSON 的片段。"""
    literal = json.dumps([list(r) for r in rows], ensure_ascii=False)
    if language in ("js", "javascript", "node"):
        return (
            "const __db_rows__ = " + literal + ";\n"
            "const __db_res__ = {};\n"
            "for (const __r of __db_rows__) {\n"
            "  try { __db_res__[__r[0]] = eval(__r[1]); } catch (e) { __db_res__[__r[0]] = null; }\n"
            "}\n"
            "console.log('" + _CODE_RESULT_MARKER + "' + JSON.stringify(__db_res__));\n"
        )
    return (
        "import json as __db_json__\n"
        "__db_rows__ = " + literal + "\n"
        "__db_res__ = {}\n"
        "for __r in __db_rows__:\n"
        "    try:\n"
        "        __db_res__[__r[0]] = eval(__r[1], globals())\n"
        "    except Exception:\n"
        "        __db_res__[__r[0]] = None\n"
        "import sys as __db_sys__\n"
        "__db_sys__.stdout.write('\\n" + _CODE_RESULT_MARKER + "' + __db_json__.dumps(__db_res__, ensure_ascii=False, default=str))\n"
    )


def _parse_code_result(stdout_raw: str):
    """从 stdout 末尾解析出结果标记行（main 返回值或声明变量字典），并去掉标记行。
    返回 (clean_stdout, payload)；payload 可能是 dict / list / 标量，未找到为 None。"""
    lines = stdout_raw.splitlines()
    payload = None
    clean: list[str] = lines
    for i in range(len(lines) - 1, -1, -1):
        if lines[i].startswith(_CODE_RESULT_MARKER):
            raw = lines[i][len(_CODE_RESULT_MARKER):].strip()
            try:
                payload = json.loads(raw)
            except (json.JSONDecodeError, ValueError):
                payload = None
            clean = [l for l in lines if not l.startswith(_CODE_RESULT_MARKER)]
            break
    return "\n".join(clean), payload


def _run_code_node(data: dict, timeout: float, cancel_event) -> dict:
    code = str(data.get("code") or "")
    if not code.strip():
        return {"stdout": "", "stderr": "", "exit_code": 0}
    language = str(data.get("language") or "python").strip().lower()
    rows = _code_output_rows(data)
    # 主函数约定优先：注入 params → main() → 取其返回值作为节点输出（coze 代码节点语义）
    use_main = bool(_MAIN_JS_RE.search(code) or _MAIN_PY_RE.search(code))
    if use_main:
        code = code.rstrip("\n") + "\n" + _code_main_footer(_code_input_params(data), language)
    elif rows:
        code = code.rstrip("\n") + "\n" + _code_result_footer(rows, language)
    if language in ("js", "javascript", "node"):
        args = ["node", "-e", code]
    else:
        args = [_python_exe(), "-c", code]
    try:
        proc = subprocess.Popen(
            args, cwd=str(project_root()),
            stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, encoding="utf-8", errors="replace",
            env=_subprocess_env(),
            # Windows 下禁止为子进程分配控制台窗口（避免代码节点弹出黑框）
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    except OSError as e:
        raise WorkflowError("NODE_CODE_FAILED", f"代码进程启动失败：{e}")

    out_chunks: list[str] = []
    err_chunks: list[str] = []

    def _reader(stream, sink: list) -> None:
        try:
            for line in stream:
                sink.append(line)
        except Exception:  # noqa: BLE001
            pass
        finally:
            try:
                stream.close()
            except Exception:  # noqa: BLE001
                pass

    t_out = threading.Thread(target=_reader, args=(proc.stdout, out_chunks), daemon=True)
    t_err = threading.Thread(target=_reader, args=(proc.stderr, err_chunks), daemon=True)
    t_out.start()
    t_err.start()

    deadline = time.monotonic() + timeout
    timed_out = False
    cancelled = False
    while True:
        try:
            proc.wait(timeout=0.1)
            break
        except subprocess.TimeoutExpired:
            if cancel_event.is_set():
                cancelled = True
                _kill_process(proc)
                break
            if time.monotonic() >= deadline:
                timed_out = True
                _kill_process(proc)
                break
    t_out.join(timeout=2)
    t_err.join(timeout=2)
    if cancelled:
        raise WorkflowError("NODE_CANCELLED", "代码节点已取消")
    if timed_out:
        raise WorkflowError("NODE_CODE_FAILED", f"代码执行超时（{timeout:g}s）")
    rc = proc.returncode
    if rc != 0:
        tail = "".join(err_chunks).strip().splitlines()
        hint = f"：{tail[-1]}" if tail else ""
        raise WorkflowError("NODE_CODE_FAILED", f"代码执行失败（退出码 {rc}）{hint}")
    stdout_raw = "".join(out_chunks)
    stdout_clean, declared = _parse_code_result(stdout_raw)
    output = {
        "stdout": stdout_clean,
        "stderr": "".join(err_chunks),
        "exit_code": rc,
    }
    if isinstance(declared, dict):
        output.update(declared)
    elif declared is not None:
        output["result"] = declared
    return output


def _run_workflow_node(node: dict, data: dict, run: dict, timeout: float,
                       cancel_event: threading.Event) -> dict:
    """工作流节点：同步内联执行目标工作流，返回其结束节点输出。

    子运行不注册 _runs、不推送事件，使用独立取消事件；全局变量继承父运行快照，
    局部变量使用目标工作流自身的 variables。
    """
    target_id = str(data.get("workflow_id") or "").strip()
    if not target_id:
        raise WorkflowError("WORKFLOW_CALL_INVALID", "工作流节点缺少目标 workflow_id")

    # 调用保护：自调用 / 循环调用 / 深度超限
    call_stack = list(run.get("call_stack") or [])
    current_id = call_stack[-1] if call_stack else str(run.get("workflow_id") or "")
    if target_id == current_id:
        raise WorkflowError("WORKFLOW_CALL_INVALID", "工作流节点不能调用自身")
    if target_id in call_stack:
        path = " → ".join([*call_stack, target_id])
        raise WorkflowError("WORKFLOW_CALL_CYCLE", f"检测到循环调用：{path}")
    if len(call_stack) >= 5:
        raise WorkflowError(
            "WORKFLOW_CALL_DEPTH_EXCEEDED",
            f"工作流调用深度超过上限 5（当前 {len(call_stack)} 层）")

    try:
        target = get_workflow(target_id)
    except WorkflowError as e:
        raise WorkflowError(
            "WORKFLOW_CALL_INVALID",
            f"目标工作流不存在：{target_id}（{e.message}）") from None
    errors = validate_workflow(target, check_tools=True)
    if errors:
        raise WorkflowError(
            "WORKFLOW_CALL_INVALID",
            f"目标工作流校验失败：{'；'.join(errors[:3])}")

    # 目标工作流做深拷贝：回写输入不影响磁盘上的工作流定义
    target_wf = copy.deepcopy(target)
    decls = _workflow_start_inputs(target_wf)
    mapped: dict = {}
    raw_inputs = data.get("inputs")
    for item in raw_inputs if isinstance(raw_inputs, list) else []:
        if not isinstance(item, dict):
            continue
        name = str(item.get("name") or "").strip()
        if not name:
            continue
        if name not in decls:
            raise WorkflowError(
                "WORKFLOW_CALL_INVALID",
                f"工作流节点输入 {name} 在目标工作流中不存在")
        value = _resolve_call_value(item.get("value"), run["variables"])
        if decls[name].get("required") and _call_value_empty(value):
            raise WorkflowError(
                "WORKFLOW_CALL_INVALID",
                f"工作流节点缺少目标工作流的必填输入：{name}")
        mapped[name] = _coerce_variable_value(decls[name].get("type"), value)
    # 映射值写入目标所有开始节点的同名变量；未映射项保留目标自身默认值
    for n in target_wf.get("nodes") or []:
        if not (isinstance(n, dict) and n.get("type") == "start"):
            continue
        sdata = n.get("data") if isinstance(n.get("data"), dict) else {}
        for v in sdata.get("variables") or []:
            if isinstance(v, dict) and str(v.get("name") or "").strip() in mapped:
                v["value"] = copy.deepcopy(mapped[str(v.get("name") or "").strip()])

    order = _topo_order(target_wf)
    nodes_by_id = {
        n["id"]: n for n in (target_wf.get("nodes") or [])
        if isinstance(n, dict) and isinstance(n.get("id"), str)
    }
    local_vars = (_scope_initial_variables(target_wf).get("local") or {})
    with run["lock"]:
        parent_global = copy.deepcopy((run.get("variables") or {}).get("global") or {})
    parent_wid = str(run.get("workflow_id") or "")
    sub_run = {
        "run_id": uuid.uuid4().hex,
        "workflow_id": f"{parent_wid}::call:{target_id}",
        # 调用子画布内联展开到根画布：其浏览器节点复用根画布会话（见 _browser_tab）
        "browser_workflow_id": (call_stack[0] if call_stack else parent_wid),
        "status": "running",
        "started_at": _now(),
        "finished_at": None,
        "nodes": {
            nid: {
                "id": nid,
                "type": str(nodes_by_id[nid].get("type") or ""),
                "status": "pending",
                "input": None,
                "output": None,
                "error": None,
                "logs": [],
                "started_at": None,
                "finished_at": None,
            }
            for nid in order
        },
        "workflow": target_wf,
        "variables": {"global": parent_global, "local": local_vars},
        "branches": {},
        "async_tasks": {},
        "async_threads": [],
        "lock": threading.RLock(),
        "cancel_event": threading.Event(),
        "pause_ctl": run.get("pause_ctl"),
        "call_stack": [*call_stack, target_id],
    }

    started = time.monotonic()

    def _target_run() -> None:
        _execute_run(sub_run, target_wf, order, None)

    worker = threading.Thread(
        target=_target_run, daemon=True,
        name=f"wf-call-{str(node.get('id') or target_id)[:8]}-{sub_run['run_id'][:8]}")
    worker.start()
    deadline = started + timeout
    while worker.is_alive():
        if cancel_event.is_set():
            sub_run["cancel_event"].set()
            raise WorkflowError("NODE_CANCELLED", "工作流调用已取消")
        if time.monotonic() >= deadline:
            sub_run["cancel_event"].set()
            raise WorkflowError("NODE_TIMEOUT", f"工作流调用超时（{timeout:g}s）")
        worker.join(0.05)

    if sub_run.get("status") != "success":
        failed = next(
            (r for r in sub_run["nodes"].values() if r.get("status") == "failed"), None)
        code = "NODE_FAILED"
        message = ""
        if failed and isinstance(failed.get("error"), dict):
            code = str(failed["error"].get("code") or code)
            message = str(failed["error"].get("message") or "")
        raise WorkflowError(
            "WORKFLOW_CALL_FAILED",
            f"目标工作流 {target_id} 执行失败：节点 "
            f"{failed.get('id') if failed else '-'}（{code}）{message}")

    # 按拓扑顺序合并已成功执行的结束节点输出，同名后者覆盖
    merged: dict = {}
    end_nodes: dict = {}
    last_end_id = ""
    for nid in order:
        node_def = nodes_by_id.get(nid) or {}
        rec = sub_run["nodes"].get(nid) or {}
        if str(node_def.get("type") or "") != "end":
            continue
        if rec.get("status") != "success":
            continue
        output = rec.get("output")
        output = output if isinstance(output, dict) else {}
        merged.update(output)
        end_nodes[nid] = copy.deepcopy(output)
        last_end_id = nid

    result = dict(merged)
    result["__workflow_id"] = str(target_wf.get("id") or target_id)
    result["__workflow_name"] = str(
        target_wf.get("name") or data.get("workflow_name") or "")
    result["__end_node_id"] = last_end_id
    result["__end_nodes"] = end_nodes
    result["__elapsed_ms"] = int((time.monotonic() - started) * 1000)
    return result


# ---- 运行时 fan-out（子 Agent / 浏览器自动化 / 子流程并发扇出）----
_FANOUT_MODES = ("agent", "browser", "subflow")
_FANOUT_DEFAULT_TIMEOUT = 120.0
_FANOUT_DEFAULT_CONCURRENCY = 3
_FANOUT_MAX_CONCURRENCY = 16
_FANOUT_MAX_ITEMS = 200
_BROWSER_FANOUT_ACTIONS = ("open", "wait", "click", "input", "extract", "js", "screenshot")


def _fanout_item_key(item, index: int) -> str:
    if isinstance(item, dict):
        for key in ("key", "id", "name"):
            value = item.get(key)
            if value not in (None, ""):
                return str(value)
    return str(index)


def _fanout_summary(children: list[dict]) -> dict:
    counts = {"total": len(children), "pending": 0, "running": 0,
              "success": 0, "failed": 0, "cancelled": 0}
    for child in children:
        status = str(child.get("status") or "pending")
        counts[status] = counts.get(status, 0) + 1
    return counts


def _fanout_errors(children: list[dict]) -> list[dict]:
    errors: list[dict] = []
    for child in children:
        err = child.get("error")
        if isinstance(err, dict):
            errors.append({
                "index": child.get("index"),
                "key": child.get("key"),
                "code": err.get("code") or "NODE_FANOUT_FAILED",
                "message": err.get("message") or "",
            })
    return errors


def _fanout_event_snapshot(entry: dict) -> dict:
    """事件用轻量扇出快照：子任务 status 全量，output 裁成 preview（避免大结果卡 SSE）。"""
    children: list[dict] = []
    for child in entry.get("children") or []:
        item = {k: copy.deepcopy(v) for k, v in child.items() if k != "output"}
        output = child.get("output")
        if output is not None:
            try:
                preview = json.dumps(output, ensure_ascii=False, default=str)
            except Exception:  # noqa: BLE001
                preview = str(output)
            item["output_preview"] = preview[:400]
        children.append(item)
    return {
        "fanout_id": entry.get("fanout_id"),
        "node_id": entry.get("node_id"),
        "mode": entry.get("mode"),
        "status": entry.get("status"),
        "total": entry.get("total"),
        "concurrency": entry.get("concurrency"),
        "started_at": entry.get("started_at"),
        "finished_at": entry.get("finished_at"),
        "summary": _fanout_summary(children),
        "errors": _fanout_errors(children),
        "children": children,
    }


def _fanout_init(run: dict, node_id: str, mode: str, total: int,
                 concurrency: int, item_keys: list[str]) -> dict:
    entry = {
        "fanout_id": uuid.uuid4().hex[:12],
        "node_id": node_id,
        "mode": mode,
        "status": "running",
        "total": total,
        "concurrency": concurrency,
        "started_at": _now(),
        "finished_at": None,
        "children": [
            {
                "index": i,
                "key": item_keys[i] if i < len(item_keys) else str(i),
                "status": "pending",
                "started_at": None,
                "finished_at": None,
                "duration_ms": None,
                "output": None,
                "error": None,
            }
            for i in range(total)
        ],
    }
    with run["lock"]:
        run.setdefault("fanouts", {})[entry["fanout_id"]] = entry
    return entry


def _fanout_emit_state(run: dict, emit, entry: dict) -> None:
    with run["lock"]:
        snapshot = _fanout_event_snapshot(entry)
    _emit_event(emit, "workflow.fanout.updated", {
        "run_id": run.get("run_id"),
        "workflow_id": run.get("workflow_id"),
        "node_id": entry.get("node_id"),
        "fanout": snapshot,
    })
    _persist_run_state(run)


def _fanout_update_child(run: dict, emit, entry: dict, index: int, **patch) -> None:
    with run["lock"]:
        if index < 0 or index >= len(entry["children"]):
            return
        entry["children"][index].update(patch)
        entry["summary"] = _fanout_summary(entry["children"])
    _fanout_emit_state(run, emit, entry)


def _fanout_run_agent_child(data: dict, scope: dict, run: dict, node_id: str,
                            index: int, fanout_id: str, timeout: float, emit):
    """扇出 agent 子任务：绑定全局 Agent 或内联配置，独立日志与浏览器标签键。"""
    from . import agent_profile_service, agent_service

    prompt = _interpolate(str(data.get("prompt") or ""), scope)
    bound_id = str(data.get("agent_id") or "").strip()
    if bound_id:
        try:
            profile = agent_profile_service.resolve(bound_id)
        except agent_profile_service.AgentProfileError as e:
            raise WorkflowError(e.code or "AGENT_NOT_FOUND",
                                e.message or str(e)) from None
        child_data = {**profile, "prompt": prompt}
    else:
        skip = {"items", "concurrency", "mode", "allow_partial", "body", "steps"}
        child_data = {k: copy.deepcopy(v) for k, v in data.items() if k not in skip}
        child_data["prompt"] = prompt
        if "system_prompt" in child_data:
            child_data["system_prompt"] = _interpolate(
                str(child_data.get("system_prompt") or ""), scope)
    child_id = f"{node_id}_fan{index}"
    log_file = agent_service.default_log_path(
        str(run.get("workflow_id") or ""), str(run.get("run_id") or ""), child_id)
    try:
        result = agent_service.run_agent(
            child_data,
            timeout=timeout,
            cancel_event=run["cancel_event"],
            tab_id=f"{_browser_tab(run)}#fan{fanout_id[:6]}_{index}",
            workflow_id=str(run["workflow_id"]),
            run_id=str(run["run_id"]),
            node_id=child_id,
            log_path=log_file,
        )
    except agent_service.AgentError as e:
        raise WorkflowError(e.code or "NODE_AGENT_FAILED",
                            e.message or str(e)) from None
    if not isinstance(result, dict):
        raise WorkflowError("NODE_AGENT_FAILED", "Agent 子任务输出必须是 JSON 对象")
    return result


def _fanout_browser_steps(data: dict) -> list:
    raw_steps = data.get("steps")
    if isinstance(raw_steps, list) and raw_steps:
        return raw_steps
    # 简化配置兜底：url → extract_selector → screenshot 顺序编排
    steps: list[dict] = []
    if str(data.get("url") or "").strip():
        steps.append({"action": "open", "url": data.get("url")})
    if str(data.get("extract_selector") or "").strip():
        steps.append({
            "action": "extract",
            "selector": data.get("extract_selector"),
            "mode": data.get("extract_mode") or "text",
            "attr": data.get("extract_attr") or "",
        })
    if data.get("screenshot"):
        steps.append({
            "action": "screenshot",
            "full_page": bool(data.get("full_page", False)),
        })
    return steps


def _fanout_run_browser_child(data: dict, scope: dict, run: dict, node_id: str,
                              index: int, fanout_id: str, timeout: float, emit):
    """扇出浏览器子任务：独立 tab_id 会话隔离并发，完成/失败均释放宿主。"""
    _browser_guard()
    steps = _fanout_browser_steps(data)
    if not steps:
        raise WorkflowError("NODE_FANOUT_FAILED", "浏览器扇出缺少 steps 或 url")
    tab_id = f"{_browser_tab(run)}#fan{fanout_id[:6]}_{index}"
    child_run = dict(run)
    child_run["workflow_id"] = f"{run['workflow_id']}::fanout{fanout_id[:6]}_{index}"
    child_node = {"id": f"{node_id}_fan{index}"}
    outputs: list[dict] = []
    first_action = ""
    for raw in steps:
        if isinstance(raw, dict):
            first_action = str(raw.get("action") or "").strip().lower()
            break
    try:
        if first_action != "open":
            _browser_call(
                lambda: browser_automation.ensure_session(tab_id, "about:blank"),
                "创建浏览器会话", tab_id)
        for raw_step in steps:
            if run["cancel_event"].is_set():
                raise WorkflowError("NODE_CANCELLED", "并行扇出已取消")
            if not isinstance(raw_step, dict):
                continue
            step = _interpolate(copy.deepcopy(raw_step), scope)
            action = str(step.get("action") or "").strip().lower()
            step_timeout = max(1.0, min(_float_or(step.get("timeout"), timeout), 3600.0))
            if action == "open":
                out = _run_browser_open(
                    child_node, {"url": step.get("url")}, child_run, step_timeout, tab_id)
            elif action == "wait":
                out = _run_browser_wait(
                    child_node,
                    {"selector": step.get("selector"),
                     "visible": step.get("visible", True)},
                    child_run, step_timeout, tab_id)
            elif action == "click":
                out = _run_browser_click(
                    child_node,
                    {"selector": step.get("selector"),
                     "use_cdp": bool(step.get("use_cdp", False))},
                    child_run, step_timeout, tab_id)
            elif action == "input":
                out = _run_browser_input(
                    child_node,
                    {"selector": step.get("selector"), "text": step.get("text")},
                    child_run, step_timeout, tab_id)
            elif action == "extract":
                out = _run_browser_extract(
                    child_node,
                    {"selector": step.get("selector"),
                     "mode": step.get("mode") or "text",
                     "attr": step.get("attr") or ""},
                    child_run, step_timeout, tab_id)
            elif action == "js":
                out = _run_browser_js(
                    child_node, {"script": step.get("script")},
                    child_run, step_timeout, tab_id)
            elif action == "screenshot":
                out = _run_browser_screenshot(
                    child_node, {"full_page": bool(step.get("full_page", False))},
                    child_run, step_timeout, tab_id)
            else:
                raise WorkflowError("NODE_FANOUT_FAILED",
                                    f"未知浏览器扇出动作：{action or '(空)'}")
            outputs.append({"action": action, "output": out})
    finally:
        try:
            browser_automation.release_session(tab_id)
        except Exception:  # noqa: BLE001 —— 释放失败不影响子任务结果
            pass
    return {"steps": outputs, "last": outputs[-1]["output"] if outputs else {}}


def _run_fanout_node(node: dict, data: dict, run: dict, emit=None) -> dict:
    """扇出节点：动态并行调度多个子任务/子流程，聚合子任务状态与结果。"""
    node_id = str(node.get("id") or "")
    mode = str(data.get("mode") or "agent").strip().lower()
    if mode not in _FANOUT_MODES:
        raise WorkflowError("NODE_FANOUT_FAILED", f"扇出模式无效：{mode!r}")
    raw_items = data.get("items")
    resolved_items = _interpolate(raw_items, run.get("variables") or {}, strict=False)
    items = _as_items(resolved_items)
    if len(items) > _FANOUT_MAX_ITEMS:
        raise WorkflowError(
            "NODE_FANOUT_LIMIT",
            f"扇出项数 {len(items)} 超过系统上限 {_FANOUT_MAX_ITEMS}")
    try:
        child_timeout = max(
            1.0, min(float(data.get("timeout") or _FANOUT_DEFAULT_TIMEOUT), 3600.0))
    except (TypeError, ValueError):
        child_timeout = _FANOUT_DEFAULT_TIMEOUT
    concurrency = min(
        max(1, int(_float_or(data.get("concurrency"), _FANOUT_DEFAULT_CONCURRENCY))),
        _FANOUT_MAX_CONCURRENCY,
        max(1, len(items)),
    )
    allow_partial = bool(data.get("allow_partial", False))
    item_keys = [_fanout_item_key(item, i) for i, item in enumerate(items)]
    entry = _fanout_init(run, node_id, mode, len(items), concurrency, item_keys)
    started = time.monotonic()
    rec = (run.get("nodes") or {}).get(node_id)
    if isinstance(rec, dict):
        rec["logs"].append(
            f"并行扇出开始：模式 {mode}，共 {len(items)} 项，并发 {concurrency}")
    _fanout_emit_state(run, emit, entry)

    def _finish() -> tuple[dict, str]:
        duration_ms = int((time.monotonic() - started) * 1000)
        with run["lock"]:
            summary = _fanout_summary(entry["children"])
            children_copy = copy.deepcopy(entry["children"])
        if summary["cancelled"] and run["cancel_event"].is_set():
            final_status = "cancelled"
        elif summary["failed"]:
            final_status = "partial" if allow_partial else "failed"
        else:
            final_status = "success"
        with run["lock"]:
            entry["status"] = final_status
            entry["finished_at"] = _now()
            entry["summary"] = summary
        _fanout_emit_state(run, emit, entry)
        results = [{
            "index": child.get("index"),
            "key": child.get("key"),
            "status": child.get("status"),
            "output": child.get("output"),
            "error": child.get("error"),
            "duration_ms": child.get("duration_ms"),
            "started_at": child.get("started_at"),
            "finished_at": child.get("finished_at"),
        } for child in children_copy]
        output = {
            "fanout_id": entry["fanout_id"],
            "mode": mode,
            "status": final_status,
            "total": summary["total"],
            "succeeded": summary["success"],
            "failed": summary["failed"],
            "cancelled": summary["cancelled"],
            "summary": summary,
            "results": results,
            "errors": _fanout_errors(children_copy),
            "duration_ms": duration_ms,
        }
        if isinstance(rec, dict):
            rec["logs"].append(
                f"并行扇出结束：成功 {summary['success']} / 失败 {summary['failed']} "
                f"/ 取消 {summary['cancelled']}")
        return output, final_status

    if not items:
        output, final_status = _finish()
        return output

    def _work(i: int) -> None:
        item = items[i]
        _fanout_update_child(run, emit, entry, i, status="running", started_at=_now())
        started_i = time.monotonic()
        try:
            if run["cancel_event"].is_set():
                raise WorkflowError("NODE_CANCELLED", "并行扇出已取消")
            with run["lock"]:
                scope = copy.deepcopy(run.get("variables") or {})
            scope["fanout"] = {
                "index": i,
                "item": copy.deepcopy(item),
                "length": len(items),
                "key": item_keys[i],
            }
            if mode == "agent":
                out = _fanout_run_agent_child(
                    data, scope, run, node_id, i, entry["fanout_id"],
                    child_timeout, emit)
            elif mode == "browser":
                out = _fanout_run_browser_child(
                    data, scope, run, node_id, i, entry["fanout_id"],
                    child_timeout, emit)
            else:
                out = _run_subgraph(
                    run, data, {"fanout": scope["fanout"]},
                    f"fanout{entry['fanout_id'][:6]}_{i}")
            _fanout_update_child(
                run, emit, entry, i, status="success",
                output=copy.deepcopy(out), error=None,
                finished_at=_now(),
                duration_ms=int((time.monotonic() - started_i) * 1000))
        except WorkflowError as e:
            status = "cancelled" if e.code == "NODE_CANCELLED" else "failed"
            _fanout_update_child(
                run, emit, entry, i, status=status,
                output=copy.deepcopy(getattr(e, "output", None)),
                error={"code": e.code or "NODE_FAILED",
                       "message": e.message or str(e)},
                finished_at=_now(),
                duration_ms=int((time.monotonic() - started_i) * 1000))
        except Exception as e:  # noqa: BLE001 —— 单个子任务失败不影响其他分支
            _fanout_update_child(
                run, emit, entry, i, status="failed",
                error={"code": "NODE_FAILED", "message": str(e)},
                finished_at=_now(),
                duration_ms=int((time.monotonic() - started_i) * 1000))

    pool = ThreadPoolExecutor(max_workers=concurrency,
                              thread_name_prefix="wf-fanout")
    futures = [pool.submit(_work, i) for i in range(len(items))]
    try:
        for future in as_completed(futures):
            try:
                future.result()
            except Exception:  # noqa: BLE001 —— _work 内部已收敛，这里仅兜底
                pass
    finally:
        pool.shutdown(wait=True, cancel_futures=True)

    output, final_status = _finish()
    if final_status == "cancelled":
        raise WorkflowError("NODE_CANCELLED", "并行扇出已取消", output=output)
    if final_status == "failed":
        raise WorkflowError(
            "NODE_FANOUT_FAILED",
            f"并行扇出存在 {output['failed']} 个失败子任务", output=output)
    return output


def _execute_node(node: dict, data: dict, run: dict, emit=None):
    ntype = str(node.get("type") or "")
    cancel_event = run["cancel_event"]
    if ntype == "start":
        return _start_output(data)
    if ntype == "end":
        return _end_output(data, run["variables"])
    if ntype == "code":
        return _run_code_node(data, _node_timeout(ntype, data), cancel_event)
    if ntype == "if":
        return _run_if_node(node, data, run)
    if ntype == "error":
        return _run_error_node(node, data, run)
    if ntype == "loop":
        return _run_loop_node(data, run)
    if ntype == "batch":
        return _run_batch_node(data, run)
    if ntype == "aggregate":
        return _run_aggregate_node(data)
    if ntype == "async_task":
        return _run_async_node(node, data, run)
    if ntype == "tool":
        return _run_tool_node(data, _node_timeout(ntype, data), cancel_event)
    if ntype == "plugin":
        return _run_plugin_node(data, _node_timeout(ntype, data), cancel_event)
    if ntype == "command":
        return _run_command(data, _node_timeout(ntype, data), cancel_event)
    if ntype == "http":
        return _run_http(data, _node_timeout(ntype, data))
    if ntype == "llm":
        return _run_llm_node(data, _node_timeout(ntype, data))
    if ntype == "agent":
        return _run_agent_node(
            node, data, run, _node_timeout(ntype, data), cancel_event, emit)
    if ntype == "workflow":
        return _run_workflow_node(
            node, data, run, _node_timeout(ntype, data), cancel_event)
    if ntype == "fanout":
        return _run_fanout_node(node, data, run, emit)
    if ntype == "image_ai":
        return _run_image_node(data, _node_timeout(ntype, data))
    if ntype == "video_ai":
        return _run_video_node(data, _node_timeout(ntype, data))
    if ntype == "audio_ai":
        return _run_audio_node(data, _node_timeout(ntype, data))
    if ntype == "delay":
        return _run_delay(data, cancel_event)
    if ntype in _BROWSER_NODE_TYPES:
        if cancel_event.is_set():
            raise WorkflowError("NODE_CANCELLED", "浏览器节点已取消")
        _browser_guard()
        handler = _BROWSER_HANDLERS[ntype]
        return handler(node, data, run, _node_timeout(ntype, data), _browser_tab(run))
    raise WorkflowError("NODE_UNKNOWN", f"未知节点类型：{ntype}")


def _topo_order(workflow: dict) -> list[str]:
    """Kahn 拓扑排序（保持节点声明顺序，结果稳定），剔除 IF 回跳触发边（连接器保留参与排序）。

    便利贴（note）与分组容器（group）为纯画布组织节点，不进执行序：
    构建图前即从参与集合中剔除。
    """
    nodes = [n for n in (workflow.get("nodes") or [])
             if isinstance(n, dict) and isinstance(n.get("id"), str)
             and str(n.get("type") or "") not in ("note", "group")]
    ids = [n["id"] for n in nodes]
    # 只剔除触发边 key；连接器（IF_i→IF_{i+1}）保留在 Kahn 图中
    triggers_map, _ = _loopback_triggers(workflow)
    trigger_keys = {v["key"] for v in triggers_map.values()}
    indeg = {nid: 0 for nid in ids}
    adj: dict[str, list[str]] = {nid: [] for nid in ids}
    for i, e in enumerate(workflow.get("edges") or []):
        if not isinstance(e, dict):
            continue
        key = _loopback_edge_key(e, i)
        if key in trigger_keys:
            continue  # 剔除触发边
        src, dst = e.get("source"), e.get("target")
        if src in adj and dst in indeg:
            adj[src].append(dst)
            indeg[dst] += 1
    queue = [nid for nid in ids if indeg[nid] == 0]
    out: list[str] = []
    while queue:
        cur = queue.pop(0)
        out.append(cur)
        for nxt in adj[cur]:
            indeg[nxt] -= 1
            if indeg[nxt] == 0:
                queue.append(nxt)
    if len(out) != len(ids):
        raise WorkflowError("WORKFLOW_INVALID", "工作流存在环，无法按拓扑顺序执行")
    return out


def _loopback_edge_key(e: dict, i: int) -> str:
    """边身份：有 id 用 id，无 id 回退到 'pos:{i}'（下标），全仓库统一此规则。"""
    eid = e.get("id")
    return str(eid) if isinstance(eid, str) and eid else f"pos:{i}"


def _loopback_edges(workflow: dict) -> set[str]:
    """返回回跳边身份集合（边身份 = _loopback_edge_key）。

    回跳边定义：源节点 type == "if" 且删去该边后 target 可达 source（即在原图中形成环）。
    子画布（容器 body）不参与此计算——子画布仍维持「禁止成环」的现有行为。
    """
    nodes = [n for n in (workflow.get("nodes") or [])
             if isinstance(n, dict) and isinstance(n.get("id"), str)]
    ids = {n["id"] for n in nodes}
    types = {n["id"]: str(n.get("type") or "") for n in nodes}
    raw_edges = workflow.get("edges") or []
    # 邻接表（全部边，用于 BFS 可达性判断）
    adj: dict[str, list[str]] = {nid: [] for nid in ids}
    for e in raw_edges:
        if not isinstance(e, dict):
            continue
        src, dst = e.get("source"), e.get("target")
        if src in ids and dst in ids:
            adj[src].append(dst)
    # 预计算每条边剔除后的邻接表增量：对每条候选回跳边，在剔除该边的图中 BFS 判断 target→source 是否可达
    result: set[str] = set()
    for i, e in enumerate(raw_edges):
        if not isinstance(e, dict):
            continue
        src, dst = e.get("source"), e.get("target")
        if not isinstance(src, str) or not isinstance(dst, str):
            continue
        if src not in ids or dst not in ids:
            continue
        # 源节点必须是 if
        if types.get(src) != "if":
            continue
        key = _loopback_edge_key(e, i)
        # 在剔除本边后的图上，判断 dst 是否能到达 src
        # BFS：从 dst 出发，沿 adj 但跳过本边（src→dst）
        if dst not in adj:
            continue
        from collections import deque
        visited: set[str] = set()
        dq: deque[str] = deque()
        dq.append(dst)
        visited.add(dst)
        found = False
        while dq:
            cur = dq.popleft()
            if cur == src:
                found = True
                break
            for nxt in adj.get(cur, []):
                # 跳过本边（cur == src 且 nxt == dst）
                if cur == src and nxt == dst:
                    continue
                if nxt not in visited:
                    visited.add(nxt)
                    dq.append(nxt)
        if found:
            result.add(key)
    return result


def _loopback_triggers(workflow: dict) -> tuple[dict[str, dict], set[str]]:
    """把回跳判定集合 L 拆成「触发边」与「链连接器」两类，返回 (triggers, connector_keys)。

    定义（在 L 边 = 源为 IF 且删边后 target 可达 source 的边上）：
    - 触发边：目标节点自身不拥有任何 L 边（即回跳口 IF→T，T 是链共享目标）；
    - 连接器：目标是「自己也有 L 边」的 IF（链上 IF_i→IF_{i+1}，目标 IF 也在 owners 中）。
    只有触发边参与 Kahn 剔除、执行触发、区域闭包剔除；连接器保留在 preds/拓扑顺序里，
    按现有 IF 分支门控（_edge_active）自然放行/跳过。

    返回：
    - triggers: dict[src_if_id -> {"target": T, "key": 边身份, "handle": 归一 sourceHandle}]
      同一 IF 多条触发边取首条（剩余由校验规则兜底报错）；
    - connector_keys: set[str]，所有 L 边中属于连接器的边身份集合。
    """
    lb_keys = _loopback_edges(workflow)
    nodes = [n for n in (workflow.get("nodes") or [])
             if isinstance(n, dict) and isinstance(n.get("id"), str)]
    types = {n["id"]: str(n.get("type") or "") for n in nodes}
    raw_edges = workflow.get("edges") or []
    # 列出 L 边 (src, dst, key, e)
    lb_details: list[tuple[str, str, str, dict]] = []
    for i, e in enumerate(raw_edges):
        if not isinstance(e, dict):
            continue
        src, dst = e.get("source"), e.get("target")
        if not isinstance(src, str) or not isinstance(dst, str):
            continue
        key = _loopback_edge_key(e, i)
        if key in lb_keys:
            lb_details.append((src, dst, key, e))
    # owners：拥有至少一条 L 边的源节点（即链上的 IF 集合）
    owners = {src for src, _, _, _ in lb_details}
    triggers: dict[str, dict] = {}
    connector_keys: set[str] = set()
    for src, dst, key, e in lb_details:
        # 目标为 IF 且自身也拥有 L 边 → 连接器（链上 IF_i→IF_{i+1}）
        if types.get(dst) == "if" and dst in owners:
            connector_keys.add(key)
            continue
        # 触发边：目标不拥有 L 边（回跳口 IF→T）
        if src in triggers:
            continue  # 同一 IF 多条触发边取首条，剩余由校验规则 ③ 报错兜住
        triggers[src] = {
            "target": dst,
            "key": key,
            "handle": str(e.get("sourceHandle") or "true"),
        }
    return triggers, connector_keys


def _reachable_from_starts(workflow: dict) -> set[str] | None:
    """从所有开始节点沿边做可达性分析。

    返回值用于跳过“画布上存在但未接入主流程”的孤立节点；
    没有开始节点时返回 None，表示不做过滤（保持旧行为）。
    """
    nodes = [n for n in (workflow.get("nodes") or [])
             if isinstance(n, dict) and isinstance(n.get("id"), str)]
    ids = {n["id"] for n in nodes}
    starts = [n["id"] for n in nodes if str(n.get("type") or "") == "start"]
    if not starts:
        return None
    adj: dict[str, list[str]] = {nid: [] for nid in ids}
    for e in workflow.get("edges") or []:
        if not isinstance(e, dict):
            continue
        src, dst = e.get("source"), e.get("target")
        if src in adj and dst in ids:
            adj[src].append(dst)
    seen = set(starts)
    stack = list(starts)
    while stack:
        cur = stack.pop()
        for nxt in adj.get(cur, []):
            if nxt not in seen:
                seen.add(nxt)
                stack.append(nxt)
    return seen


def _execute_run(run: dict, workflow: dict, order: list[str], emit) -> None:
    """运行入口：异常兜底 + 运行记录淘汰 + 子流程浏览器资源释放。"""
    try:
        _execute_run_inner(run, workflow, order, emit)
    except Exception as e:  # noqa: BLE001 —— 后台线程异常不能留下 running 状态
        finished_at = _now()
        with _runs_lock:
            with run["lock"]:
                if run.get("status") == "running":
                    run["status"] = "failed"
                    run["finished_at"] = finished_at
                    run["paused"] = False
                    run["pause_target"] = None
                    _append_operation(run, "run_finished", status="failed", emit_op=False)
        _emit_event(emit, "workflow.run.finished", {
            "run_id": run.get("run_id"),
            "workflow_id": run.get("workflow_id"),
            "status": "failed",
            "finished_at": finished_at,
            "error": {"code": "NODE_RUN_CRASH", "message": str(e)},
        })
    finally:
        with _runs_lock:
            _prune_runs_locked()
        _release_browser_sessions(str(run.get("workflow_id") or ""))


def _execute_run_inner(run: dict, workflow: dict, order: list[str], emit) -> None:
    nodes_by_id = {n["id"]: n for n in (workflow.get("nodes") or [])
                   if isinstance(n, dict) and isinstance(n.get("id"), str)}
    reachable = _reachable_from_starts(workflow)
    # 预计算回跳触发边集合；preds 只剔触发边（连接器按普通边参与上游门控与顺序约束）
    triggers_map, _ = _loopback_triggers(workflow)
    trigger_keys = {v["key"] for v in triggers_map.values()}
    preds: dict[str, list[tuple[str, str]]] = {nid: [] for nid in order}
    for i, e in enumerate(workflow.get("edges") or []):
        if not isinstance(e, dict):
            continue
        if _loopback_edge_key(e, i) in trigger_keys:
            continue
        src, dst = e.get("source"), e.get("target")
        if src in preds and dst in preds:
            preds[dst].append((src, str(e.get("sourceHandle") or "")))

    error_nodes = {
        nid for nid in order
        if str((nodes_by_id.get(nid) or {}).get("type") or "") == "error"
    }
    has_error = bool(error_nodes)

    def _edge_active(src: str, handle: str, dst_is_error: bool = False) -> bool:
        """上游命中：普通节点要求上游 success；异常分支节点放宽到上游已结束
        （success/failed），使失败也能把流程推进到异常分支做兜底；若上游是
        选择器还需命中连线端口对应的分支。"""
        src_rec = run["nodes"].get(src)
        if not src_rec:
            return False
        allowed = ("success", "failed") if dst_is_error else ("success",)
        if src_rec.get("status") not in allowed:
            return False
        src_node = nodes_by_id.get(src) or {}
        stype = str(src_node.get("type") or "")
        if stype in ("if", "error"):
            # 选择器/异常分支按命中分支门控下游连线：if 默认 true，error 默认 ok
            default = "true" if stype == "if" else "ok"
            branch = (run.get("branches") or {}).get(src)
            if branch and (handle or default) != branch:
                return False
        return True

    _emit_event(emit, "workflow.run.started", {
        "run_id": run["run_id"],
        "workflow_id": run["workflow_id"],
        "status": run["status"],
        "total": len(order),
    })

    # --- 回跳边预计算 ---
    # --- 回跳触发边预计算（连接器保留：参与区域闭包与 IF 分支门控） ---
    triggers_map, _ = _loopback_triggers(workflow)
    trigger_keys = {v["key"] for v in triggers_map.values()}
    # 收集每个带回跳触发边的 IF 节点的 lb 信息
    lb_info: dict[str, dict] = {}  # if_nid -> {target, handle, region, max_retries}
    lb_used: dict[str, int] = {}  # if_nid -> used 计数
    lb_total: int = 0  # 全局回跳执行次数
    order_set = set(order)
    if triggers_map:
        # 剔除触发边后的 DAG 邻接表（正向 + 逆向；连接器与普通边保留）
        adj_no_lb: dict[str, list[str]] = {nid: [] for nid in order}
        rev_no_lb: dict[str, list[str]] = {nid: [] for nid in order}
        for i2, e2 in enumerate(workflow.get("edges") or []):
            if not isinstance(e2, dict):
                continue
            if _loopback_edge_key(e2, i2) in trigger_keys:
                continue
            s2, d2 = e2.get("source"), e2.get("target")
            if s2 in order_set and d2 in order_set:
                adj_no_lb.setdefault(s2, []).append(d2)
                rev_no_lb.setdefault(d2, []).append(s2)
        for src, info in triggers_map.items():
            dst = info["target"]
            if src not in order_set or dst not in order_set:
                continue
            handle = info["handle"]
            # region：在 DAG（剔除触发边、保留连接器）上，前向闭包(T=dst) ∩ 反向闭包(IF=src)，含 dst 与 src
            fwd: set[str] = set()
            dq = [dst]
            while dq:
                cur = dq.pop()
                for nxt in adj_no_lb.get(cur, []):
                    if nxt not in fwd:
                        fwd.add(nxt)
                        dq.append(nxt)
            rev_seen: set[str] = set()
            dq2 = [src]
            while dq2:
                cur2 = dq2.pop()
                rev_seen.add(cur2)
                for p in rev_no_lb.get(cur2, []):
                    if p not in rev_seen:
                        rev_seen.add(p)
                        dq2.append(p)
            region_set = (fwd | {dst}) & (rev_seen | {src})
            # region 序：按 order 相对序
            region = [nid for nid in order if nid in region_set]
            # max_retries
            raw_data = nodes_by_id.get(src, {}).get("data")
            data = raw_data if isinstance(raw_data, dict) else {}
            try:
                max_retries = max(1, min(int(data.get("max_retries") or _IF_MAX_RETRIES_DEFAULT),
                                         _IF_MAX_RETRIES_CAP))
            except (ValueError, TypeError):
                max_retries = _IF_MAX_RETRIES_DEFAULT
            lb_info[src] = {
                "target": dst,
                "handle": handle,
                "region": region,
                "max_retries": max_retries,
            }
            lb_used[src] = 0

    failed = False
    cancelled = False

    def _execute_node_seq(seq: list[str], is_region: bool = False) -> tuple[bool, bool, int]:
        """在任意拓扑序节点列表上运行主执行体，返回 (failed, cancelled, stop_index)。

        is_region=True 时为区域重跑：跳过孤立节点检查（区域内节点必定可达），
        日志追加「区域重跑第 k/N 轮」，语义与主循环一致。
        """
        nonlocal failed, cancelled, lb_total
        stop_index = len(seq)
        for idx, nid in enumerate(seq):
            rec = run["nodes"][nid]
            if run["cancel_event"].is_set():
                cancelled = True
            if cancelled:
                rec["status"] = "skipped"
                rec["logs"].append("运行已取消，跳过")
                _emit_node(emit, run, rec)
                continue
            # 未从任何开始节点可达的孤立节点不执行（画布上未连线）
            if not is_region and reachable is not None and nid not in reachable:
                rec["status"] = "skipped"
                rec["logs"].append("未连接到开始节点，跳过")
                _emit_node(emit, run, rec)
                continue
            incoming = preds.get(nid, [])
            dst_is_error = nid in error_nodes
            if incoming and not any(_edge_active(src2, h, dst_is_error) for src2, h in incoming):
                rec["status"] = "skipped"
                rec["logs"].append("上游分支未命中，跳过")
                _emit_node(emit, run, rec)
                continue

            # 暂停闸门：任意节点开始前检查（指定节点前暂停 / 立即暂停的下一节点边界）
            try:
                _pause_gate(run, nid, emit)
            except WorkflowError as e:
                rec["status"] = "cancelled"
                rec["error"] = {"code": "NODE_CANCELLED",
                                "message": e.message or "节点已取消"}
                rec["logs"].append("暂停期间运行已取消，跳过")
                rec["finished_at"] = _now()
                cancelled = True
                run["cancel_event"].set()
                _emit_node(emit, run, rec)
                return failed, cancelled, idx + 1
            if run["cancel_event"].is_set():
                cancelled = True
                rec["status"] = "skipped"
                rec["logs"].append("运行已取消，跳过")
                _emit_node(emit, run, rec)
                continue

            node = nodes_by_id[nid]
            rec["status"] = "running"
            rec["started_at"] = _now()
            rec["finished_at"] = None
            if str(node.get("type") or "") == "agent":
                from . import agent_service
                rec["log_path"] = agent_service.display_log_path(
                    agent_service.default_log_path(
                        str(run.get("workflow_id") or ""),
                        str(run.get("run_id") or ""), nid))
            rec["logs"].append("节点开始执行")
            _emit_node(emit, run, rec)
            try:
                raw_data = node.get("data") if isinstance(node.get("data"), dict) else {}
                ntype = str(node.get("type") or "")
                # 容器节点的子画布保留到子运行中再插值（循环项/批处理项此时还不存在）
                if ntype in ("loop", "batch", "async_task") and isinstance(raw_data.get("body"), dict):
                    data = _interpolate(
                        {k: v for k, v in raw_data.items() if k != "body"}, run["variables"])
                    data["body"] = copy.deepcopy(raw_data["body"])
                elif ntype == "fanout":
                    # 扇出节点：items 用父作用域插值；prompt/steps/body 留到子任务内
                    # 用「父变量 + fanout 作用域」逐项插值，避免提前报未知变量。
                    data = copy.deepcopy(raw_data)
                elif ntype in ("code", "browser_js"):
                    # 代码/脚本允许出现 JS 模板 `${name}`：未知变量保持原样，已知变量照常插值
                    data = _interpolate(raw_data, run["variables"], strict=False)
                elif ntype in ("if", "end", "workflow"):
                    # 选择器/结束/工作流节点需要原始类型，交给节点内部解析（支持混合文本插值）
                    data = copy.deepcopy(raw_data)
                else:
                    data = _interpolate(raw_data, run["variables"])
                # _debug_input 保留未脱敏的已解析输入，仅供节点级重跑；不进入快照
                rec["_debug_input"] = copy.deepcopy(data)
                rec["input"] = _mask_secrets(copy.deepcopy(data))
                output = _execute_node(node, data, run, emit)
                rec["output"] = output
                rec["artifacts"] = _archive_node_artifacts(run, rec, output)
                rec["status"] = "success"
                rec["logs"].append("节点执行成功")
                with run["lock"]:
                    run["variables"][nid] = output
                # 回跳 IF 执行后检查
                lb = lb_info.get(nid)
                if lb:
                    branch = (run.get("branches") or {}).get(nid)
                    if branch == lb["handle"]:
                        lb_total += 1
                        used = lb_used.get(nid, 0)
                        max_r = lb["max_retries"]
                        # (a) 全局上限
                        if lb_total >= _IF_LOOPBACK_RUN_CAP:
                            rec["status"] = "failed"
                            rec["error"] = {
                                "code": "NODE_LOOP_LIMIT",
                                "message": "回跳次数超过运行上限",
                            }
                            rec["logs"].append(f"回跳次数超过运行上限 {_IF_LOOPBACK_RUN_CAP}")
                            failed = True
                            rec["finished_at"] = _now()
                            _emit_node(emit, run, rec)
                            stop_index = idx + 1
                            return failed, cancelled, idx + 1
                        # (b) 单 IF 重试上限
                        if used >= max_r:
                            opp = "false" if lb["handle"] == "true" else "true"
                            run.setdefault("branches", {})[nid] = opp
                            rec["logs"].append(
                                f"已达最大重试 {max_r} 次，按『{'否' if opp == 'false' else '是'}』分支继续")
                            # 不再重跑，主流程继续（下游门控用强制后的分支值）
                        else:
                            lb_used[nid] = used + 1
                            # (c) 区域重跑
                            region = lb["region"]
                            # 每次重跑给每个被重跑节点记录日志
                            for rnid in region:
                                rrec = run["nodes"].get(rnid)
                                if rrec is not None:
                                    rrec["logs"].append(
                                        f"区域重跑第 {used + 1}/{max_r} 轮")
                            # 执行区域（含 IF 本身）
                            region_failed, region_cancelled, _ = _execute_node_seq(region, is_region=True)
                            if region_cancelled:
                                cancelled = True
                                stop_index = idx + 1
                                return failed, cancelled, idx + 1
                            if region_failed:
                                failed = True
                                stop_index = idx + 1
                                return failed, cancelled, idx + 1
            except WorkflowError as e:
                if e.code == "NODE_CANCELLED" or run["cancel_event"].is_set():
                    rec["status"] = "cancelled"
                    rec["error"] = {"code": "NODE_CANCELLED",
                                    "message": e.message or "节点已取消"}
                    if getattr(e, "output", None) is not None:
                        rec["output"] = e.output
                    rec["logs"].append(f"节点已取消：{e.code} {e.message}")
                    cancelled = True
                    run["cancel_event"].set()
                else:
                    rec["status"] = "failed"
                    rec["error"] = {"code": e.code, "message": e.message}
                    if getattr(e, "output", None) is not None:
                        rec["output"] = e.output
                    rec["logs"].append(f"节点失败：{e.code} {e.message}")
                    failed = True
            except Exception as e:  # noqa: BLE001 —— 任何异常都收敛为节点失败
                rec["status"] = "failed"
                rec["error"] = {"code": "NODE_FAILED", "message": str(e)}
                rec["logs"].append(f"节点失败：NODE_FAILED {e}")
                failed = True
            rec["finished_at"] = _now()
            _emit_node(emit, run, rec)
            if cancelled:
                stop_index = idx + 1
                return failed, cancelled, idx + 1
            # 含异常分支节点时，失败不硬停：继续扫描，让异常分支链路可被推进；
            # 否则保持 fail-fast（首个失败即停，后续全跳过）。
            if failed and not has_error:
                stop_index = idx + 1
                return failed, cancelled, idx + 1
        return failed, cancelled, stop_index

    _, _, stop_index = _execute_node_seq(order)

    for nid in order[stop_index:]:
        rec = run["nodes"][nid]
        if rec["status"] == "pending":
            rec["status"] = "skipped"
            rec["logs"].append("运行提前结束，跳过")
            _emit_node(emit, run, rec)

    # 异步任务：等待后台分支结束并回写结果；失败/超时传播到主运行
    if _finish_async_tasks(run, emit):
        failed = True

    # 恢复判定：失败节点若被"命中 error 出口"的异常分支节点直接捕获，视为已恢复。
    failed_ids = {nid for nid, r in run["nodes"].items() if r["status"] == "failed"}
    caught: set = set()
    if failed_ids:
        for eid, er in run["nodes"].items():
            if str(er.get("type") or "") != "error":
                continue
            if (run.get("branches") or {}).get(eid) != "error":
                continue
            for e in workflow.get("edges") or []:
                if isinstance(e, dict) and str(e.get("target") or "") == eid:
                    s = str(e.get("source") or "")
                    if s in failed_ids:
                        caught.add(s)
    recovered = bool(failed_ids) and not (failed_ids - caught)

    if cancelled:
        final_status = "cancelled"
    elif failed and not recovered:
        final_status = "failed"
    else:
        final_status = "success"
    finished_at = _now()
    ctl = run.get("pause_ctl")
    if ctl:
        with ctl["lock"]:
            ctl["requested"] = False
            ctl["paused"] = False
            ctl["target"] = None
            ctl["event"].set()
    with _runs_lock:
        with run["lock"]:
            run["status"] = final_status
            run["recovered"] = recovered
            run["finished_at"] = finished_at
            run["paused"] = False
            run["pause_target"] = None
            # 终态与 run_finished 日志先落盘，再释放锁（保证读到终态时磁盘已同步）
            _append_operation(run, "run_finished", status=final_status, emit_op=False)
    payload = {
        "run_id": run["run_id"],
        "workflow_id": run["workflow_id"],
        "status": final_status,
        "recovered": recovered,
        "finished_at": finished_at,
    }
    if final_status == "failed":
        err_rec = next(
            (r for r in run["nodes"].values() if r["status"] == "failed"), None)
        if err_rec and err_rec.get("error"):
            payload["error"] = {**err_rec["error"], "node_id": err_rec["id"]}
    _emit_event(emit, "workflow.run.finished", payload)


def run_workflow(workflow_id, emit=None, inputs=None) -> str:
    """校验后创建运行记录并启动后台线程，立即返回 run_id。

    inputs：开始节点声明变量的运行参数（{变量名: 值}），回填到 start.data.variables[].value。
    """
    wf = get_workflow(workflow_id)
    if isinstance(inputs, dict) and inputs:
        for n in wf.get("nodes") or []:
            if not (isinstance(n, dict) and n.get("type") == "start"):
                continue
            data = n.get("data") if isinstance(n.get("data"), dict) else {}
            for v in data.get("variables") or []:
                if isinstance(v, dict):
                    name = str(v.get("name") or "")
                    if name in inputs:
                        v["value"] = inputs[name]
    errors = validate_workflow(wf, check_tools=True)
    if errors:
        joined = "；".join(errors)
        # 工作流节点调用保护在严格校验阶段也会命中，返回更具体的错误码
        if any("不能调用自身" in e for e in errors):
            raise WorkflowError("WORKFLOW_CALL_INVALID", joined)
        if any("循环调用" in e for e in errors):
            raise WorkflowError("WORKFLOW_CALL_CYCLE", joined)
        if any("调用深度超过上限" in e for e in errors):
            raise WorkflowError("WORKFLOW_CALL_DEPTH_EXCEEDED", joined)
        raise WorkflowError("WORKFLOW_INVALID", joined)
    order = _topo_order(wf)
    nodes_by_id = {n["id"]: n for n in (wf.get("nodes") or [])
                   if isinstance(n, dict) and isinstance(n.get("id"), str)}
    run_id = uuid.uuid4().hex
    run = {
        "run_id": run_id,
        "workflow_id": str(wf.get("id") or workflow_id),
        "status": "running",
        "started_at": _now(),
        "finished_at": None,
        "nodes": {
            nid: {
                "id": nid,
                "type": str(nodes_by_id[nid].get("type") or ""),
                "status": "pending",
                "input": None,
                "output": None,
                "error": None,
                "logs": [],
                "started_at": None,
                "finished_at": None,
            }
            for nid in order
        },
        "workflow": wf,
        "variables": _scope_initial_variables(wf),
        "branches": {},
        "async_tasks": {},
        "async_threads": [],
        "lock": threading.RLock(),
        "cancel_event": threading.Event(),
        "call_stack": [str(wf.get("id") or workflow_id)],
        # 第二层：暂停/恢复控制、操作日志、运行时扇出聚合、状态持久化
        "paused": False,
        "pause_target": None,
        "pause_ctl": _new_pause_ctl(),
        "operation_log": [],
        "fanouts": {},
        "_persist": True,
        "_emit": emit,
    }
    with _runs_lock:
        _runs[run_id] = run
        _prune_runs_locked()
    _append_operation(run, "run_started", emit_op=False)
    threading.Thread(
        target=_execute_run, args=(run, wf, order, emit),
        name=f"workflow-run-{run_id[:8]}", daemon=True,
    ).start()
    return run_id


def cancel_run(run_id) -> dict:
    """请求取消运行（置位 cancel_event，节点侧尽量终止）。"""
    with _runs_lock:
        run = _runs.get(str(run_id or ""))
    if run is None:
        raise WorkflowError("RUN_NOT_FOUND", f"运行 {run_id} 不存在")
    run["cancel_event"].set()
    ctl = run.get("pause_ctl")
    if ctl:
        with ctl["lock"]:
            ctl["requested"] = False
            ctl["paused"] = False
            ctl["target"] = None
            ctl["event"].set()
    with run["lock"]:
        run["paused"] = False
        run["pause_target"] = None
    if run.get("status") == "running":
        _append_operation(run, "cancel", actor="user")
    return {"ok": True}


def pause_run(run_id, node_id=None, reason: str = "", actor: str = "user") -> dict:
    """请求暂停运行：立即暂停（下一个节点边界生效）或暂停在指定节点开始前。"""
    rid = str(run_id or "")
    with _runs_lock:
        run = _runs.get(rid)
    if run is None:
        raise WorkflowError("RUN_NOT_FOUND", f"运行 {run_id} 不存在")
    with run["lock"]:
        if run.get("status") != "running":
            raise WorkflowError("RUN_NOT_RUNNING", "运行已结束，无法暂停")
    target = str(node_id or "").strip() or None
    if target:
        with run["lock"]:
            rec = (run.get("nodes") or {}).get(target)
        if rec is None:
            raise WorkflowError("RUN_NODE_NOT_FOUND", f"运行记录中不存在节点：{target}")
        if rec.get("status") != "pending":
            raise WorkflowError(
                "RUN_PAUSE_TARGET_INVALID",
                "暂停目标节点已开始或已结束，请改用立即暂停（不指定节点）")
    ctl = run.get("pause_ctl")
    if ctl is None:
        ctl = _new_pause_ctl()
        run["pause_ctl"] = ctl
    with ctl["lock"]:
        already = bool(ctl.get("requested") and ctl.get("target") == target)
        if already:
            return {"ok": True, "run_id": run["run_id"], "paused": True,
                    "pause_target": target, "already": True}
        ctl["requested"] = True
        ctl["target"] = target
        ctl["target_run_id"] = run.get("run_id")
        ctl["reason"] = str(reason or "")
        ctl["paused"] = False
        ctl["event"].clear()
    with run["lock"]:
        run["paused"] = True
        run["pause_target"] = target
    entry = _append_operation(
        run, "pause", node_id=target, reason=str(reason or ""),
        actor=str(actor or ""), emit_op=False)
    _emit_event(run.get("_emit"), "workflow.run.paused", {
        "run_id": run["run_id"],
        "workflow_id": run["workflow_id"],
        "paused": True,
        "node_id": target,
        "reason": str(reason or ""),
        "at": entry["at"],
        "operation": copy.deepcopy(entry),
    })
    return {"ok": True, "run_id": run["run_id"], "paused": True,
            "pause_target": target, "already": False}


def resume_run(run_id, actor: str = "user") -> dict:
    """恢复被暂停的运行（清除暂停标记并放行暂停闸门）。"""
    rid = str(run_id or "")
    with _runs_lock:
        run = _runs.get(rid)
    if run is None:
        raise WorkflowError("RUN_NOT_FOUND", f"运行 {run_id} 不存在")
    with run["lock"]:
        if run.get("status") != "running":
            raise WorkflowError("RUN_NOT_RUNNING", "运行已结束，无法恢复")
    ctl = run.get("pause_ctl")
    target = None
    was_paused = False
    if ctl:
        with ctl["lock"]:
            was_paused = bool(ctl.get("requested") or ctl.get("paused"))
            target = ctl.get("target")
            ctl["requested"] = False
            ctl["paused"] = False
            ctl["target"] = None
            ctl["target_run_id"] = None
            ctl["reason"] = ""
            ctl["event"].set()
    else:
        with run["lock"]:
            was_paused = bool(run.get("paused"))
    with run["lock"]:
        run["paused"] = False
        run["pause_target"] = None
    if was_paused:
        entry = _append_operation(
            run, "resume", node_id=target, actor=str(actor or ""), emit_op=False)
        _emit_event(run.get("_emit"), "workflow.run.resumed", {
            "run_id": run["run_id"],
            "workflow_id": run["workflow_id"],
            "paused": False,
            "node_id": target,
            "at": entry["at"],
            "operation": copy.deepcopy(entry),
        })
    return {"ok": True, "run_id": run["run_id"], "paused": False,
            "resumed": was_paused}


def get_run_status(run_id):
    """返回运行记录深拷贝（不含 cancel_event）；内存无记录时回退磁盘快照。"""
    with _runs_lock:
        run = _runs.get(str(run_id or ""))
    if run is None:
        return _load_persisted_run(run_id)
    return _run_snapshot(run)


def debug_node(run_id, node_id) -> dict:
    """使用运行记录中已解析的输入重跑单个节点（不改变原运行结果）。"""
    with _runs_lock:
        run = _runs.get(str(run_id or ""))
    if run is None:
        raise WorkflowError("RUN_NOT_FOUND", f"运行 {run_id} 不存在")
    with run["lock"]:
        rec = (run.get("nodes") or {}).get(str(node_id or ""))
        if rec is None:
            raise WorkflowError("RUN_NODE_NOT_FOUND", f"运行记录中不存在节点：{node_id}")
        if rec.get("status") == "running":
            raise WorkflowError("RUN_NODE_RUNNING", "该节点仍在运行，请等待结束后再重跑")
        data = copy.deepcopy(rec.get("_debug_input"))
        if not isinstance(data, dict):
            raise WorkflowError("RUN_NODE_NO_INPUT", "该节点没有可回放的输入（未执行或输入缺失）")
        workflow = run.get("workflow") or {}
        node = next((n for n in workflow.get("nodes") or []
                     if isinstance(n, dict) and n.get("id") == rec.get("id")), None)
        if node is None:
            raise WorkflowError("RUN_NODE_NOT_FOUND", "运行记录缺少节点定义")
        variables = copy.deepcopy(run.get("variables") or {})
        branches = copy.deepcopy(run.get("branches") or {})
        workflow_id = str(run.get("workflow_id") or "")

    debug_run = {
        "run_id": f"{run['run_id']}-debug",
        "workflow_id": workflow_id,
        "variables": variables,
        "branches": branches,
        "async_tasks": {},
        "async_threads": [],
        "lock": threading.RLock(),
        "cancel_event": threading.Event(),
        "call_stack": copy.deepcopy(run.get("call_stack") or []),
    }
    started_at = _now()
    started = time.monotonic()
    output = None
    error = None
    try:
        output = _execute_node(node, data, debug_run, None)
    except WorkflowError as e:
        error = {"code": e.code, "message": e.message}
    except Exception as e:  # noqa: BLE001 —— 调试重跑失败同样收敛
        error = {"code": "NODE_FAILED", "message": str(e)}
    return {
        "run_id": run["run_id"],
        "node_id": rec.get("id"),
        "status": "success" if error is None else "failed",
        "input": _mask_secrets(copy.deepcopy(data)),
        "output": output,
        "error": error,
        "started_at": started_at,
        "finished_at": _now(),
        "duration_ms": int((time.monotonic() - started) * 1000),
    }


def has_active_run(workflow_id) -> bool:
    """该工作流是否有运行中的任务（定时调度到点时用于跳过重复触发）。"""
    wid = str(workflow_id or "")
    with _runs_lock:
        return any(r["workflow_id"] == wid and r["status"] == "running"
                   for r in _runs.values())


def list_running_workflows() -> list:
    """当前运行中的工作流 id 列表（去重、排序）：前端重载后重建工作流「运行中」黄点。

    只读，读 _runs 注册表即返回，不影响在途运行。顶层运行以真实 workflow_id 登记；
    子画布/嵌套调用的 workflow_id 带 '::call::' 前缀，不会命中任何标签 id，随顶层
    一起被列出（父工作流在跑即视为该工作流在途），前端按标签 id 精确匹配即自然过滤。"""
    with _runs_lock:
        ids = {str(r.get("workflow_id") or "") for r in _runs.values()
               if r.get("status") == "running"}
    ids.discard("")
    return sorted(ids)


def list_runs(workflow_id=None) -> list:
    """最近运行摘要（按 started_at 倒序），可按工作流过滤。

    内存注册表为准；已淘汰/重启前的运行由 data/run_states 磁盘快照兜底。
    """
    wid = str(workflow_id).strip() if workflow_id else None
    with _runs_lock:
        mem_items = [{
            "run_id": r["run_id"],
            "workflow_id": r["workflow_id"],
            "status": r["status"],
            "started_at": r["started_at"],
            "finished_at": r["finished_at"],
            "paused": bool(r.get("paused", False)),
        } for r in _runs.values()]
    merged = {item["run_id"]: item for item in mem_items}
    for item in _list_persisted_run_summaries():
        merged.setdefault(item["run_id"], item)
    runs = [r for r in merged.values()
            if wid is None or r.get("workflow_id") == wid]
    runs.sort(key=lambda r: str(r.get("started_at") or ""), reverse=True)
    return runs
