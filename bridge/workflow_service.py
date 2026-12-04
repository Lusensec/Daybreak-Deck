"""工作流存储 service：data/workflows/<uuid>.json 的 CRUD 与图校验。

数据模型（version 1）：
  {
    "version": 1,
    "id": "<uuid4 hex>",
    "name": "工作流名称",
    "nodes": [{"id", "type", "x", "y", "data"}],
    "edges": [{"id", "source", "target"}],
    "viewport": {"x", "y", "zoom"},
    "created_at": "<ISO8601>",
    "updated_at": "<ISO8601>"
  }
  - 每个工作流独立一个 JSON 文件，绝不写入 config/config.json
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
import urllib.request
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path

from . import browser_automation, execute_service, llm_service, menu_service

# 项目根（bridge/workflow_service.py → 上一级）；frozen = exe 旁
if getattr(sys, "frozen", False):
    _PROJECT_ROOT = Path(sys.executable).resolve().parent
else:
    _PROJECT_ROOT = Path(__file__).resolve().parent.parent

_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
_FILE_STEM_RE = re.compile(r"[^A-Za-z0-9_-]")
_DEFAULT_NAME = "未命名工作流"
_DEFAULT_VIEWPORT = {"x": 0, "y": 0, "zoom": 1}
_START_X, _START_Y = 120, 120


class WorkflowError(Exception):
    def __init__(self, code: str, message: str = ""):
        self.code = code
        self.message = message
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
    """返回 [{id, name, node_count, updated_at}]，损坏文件跳过。"""
    d = workflows_dir()
    if not d.is_dir():
        return []
    out = []
    for p in d.glob("*.json"):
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
    return data


def create_workflow(name: str) -> dict:
    """新建工作流：uuid4 hex 文件名，默认仅含一个 start 节点（120,120）。"""
    name = (name or "").strip() or _DEFAULT_NAME
    wid = uuid.uuid4().hex
    now = _now()
    wf = {
        "version": 1,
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
        "viewport": dict(_DEFAULT_VIEWPORT),
        "created_at": now,
        "updated_at": now,
    }
    _atomic_write_json(_path_for(wid), wf)
    return wf


def save_workflow(workflow: dict) -> dict:
    """保存工作流：id 合法且已存在；保留 created_at，刷新 updated_at；原子写。

    保存时做结构与图校验（check_tools=False）：工具引用失效允许先保存再修复，
    运行前由 workflow.validate（check_tools=True）拦截。
    """
    if not isinstance(workflow, dict):
        raise WorkflowError("WORKFLOW_INVALID", "工作流数据必须是对象")
    wid = _check_id(workflow.get("id"))
    existing = get_workflow(wid)
    errors = validate_workflow(workflow, check_tools=False)
    if errors:
        raise WorkflowError("WORKFLOW_INVALID", "；".join(errors))
    now = _now()
    nodes = workflow.get("nodes")
    edges = workflow.get("edges")
    viewport = workflow.get("viewport")
    out = {
        "version": int(workflow.get("version") or 1),
        "id": wid,
        "name": str(workflow.get("name") or existing.get("name") or "").strip(),
        "nodes": nodes if isinstance(nodes, list) else [],
        "edges": edges if isinstance(edges, list) else [],
        "viewport": viewport if isinstance(viewport, dict) else dict(_DEFAULT_VIEWPORT),
        "created_at": str(existing.get("created_at") or now),
        "updated_at": now,
    }
    _atomic_write_json(_path_for(wid), out)
    return out


def rename_workflow(wid, name: str) -> dict:
    """重命名工作流（名称非空）。"""
    wf = get_workflow(wid)
    name = (name or "").strip()
    if not name:
        raise WorkflowError("WORKFLOW_INVALID", "工作流名称不能为空")
    wf["name"] = name
    wf["updated_at"] = _now()
    wf.setdefault("version", 1)
    _atomic_write_json(_path_for(wid), wf)
    return wf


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


def validate_workflow(workflow: dict, check_tools: bool = True) -> list[str]:
    """返回错误字符串列表（空 = 合法）。不抛异常，便于 RPC 直接回传。"""
    if not isinstance(workflow, dict):
        return ["工作流数据必须是对象"]

    errors: list[str] = []
    wid = workflow.get("id")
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

    # 无环（Kahn），仅统计两端都存在的边
    indeg = {nid: 0 for nid in ids}
    adj: dict[str, list[str]] = {nid: [] for nid in ids}
    for e in raw_edges:
        if not isinstance(e, dict):
            continue
        src, dst = e.get("source"), e.get("target")
        if src in known and dst in known:
            adj[src].append(dst)
            indeg[dst] += 1
    queue = [nid for nid in ids if indeg[nid] == 0]
    visited = 0
    while queue:
        cur = queue.pop()
        visited += 1
        for nxt in adj[cur]:
            indeg[nxt] -= 1
            if indeg[nxt] == 0:
                queue.append(nxt)
    if visited < len(known):
        errors.append("工作流存在环，无法按拓扑顺序执行")

    # 工具节点：data.menu/data.name 必填，可选校验工具真实存在
    for n in raw_nodes:
        if not isinstance(n, dict) or n.get("type") != "tool":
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

    return errors


# ---- 执行引擎 ----
# 运行注册表：run_id -> 运行记录（线程安全）。后台线程顺序执行节点，RPC handler 只拿 run_id。
_runs: "dict[str, dict]" = {}
_runs_lock = threading.RLock()

# 节点类型默认超时（秒）：data.timeout 优先；delay 用自身 seconds 控制等待
_NODE_DEFAULT_TIMEOUT = {
    "start": 5.0, "end": 5.0,
    "tool": 60.0, "command": 120.0, "http": 30.0,
    "code": 60.0, "async_task": 60.0, "llm": 120.0,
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


def _interpolate(value, variables: dict):
    """递归替换 data 中所有字符串的 ${nodeId.field}。"""
    if isinstance(value, str):
        return _VAR_RE.sub(lambda m: _resolve_var(m.group(1), variables), value)
    if isinstance(value, dict):
        return {k: _interpolate(v, variables) for k, v in value.items()}
    if isinstance(value, list):
        return [_interpolate(v, variables) for v in value]
    return value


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
    }


def _emit_node(emit, run: dict, rec: dict) -> None:
    _emit_event(emit, "workflow.node.updated", {
        "run_id": run["run_id"],
        "workflow_id": run["workflow_id"],
        "node": _node_snapshot(rec),
    })


def _kill_process(proc) -> None:
    try:
        proc.kill()
    except Exception:  # noqa: BLE001
        pass
    try:
        proc.wait(timeout=2)
    except Exception:  # noqa: BLE001
        pass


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
    try:
        proc = subprocess.Popen(
            command, shell=True, cwd=cwd,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, encoding="utf-8", errors="replace", **popen_kw)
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
    if timed_out:
        raise WorkflowError("NODE_COMMAND_FAILED", f"命令超时（{timeout:g}s）")
    rc = proc.returncode
    if rc != 0:
        tail = "".join(err_chunks).strip().splitlines()
        hint = f"：{tail[-1]}" if tail else ""
        raise WorkflowError("NODE_COMMAND_FAILED", f"命令执行失败（退出码 {rc}）{hint}")
    return {
        "stdout": "".join(out_chunks),
        "stderr": "".join(err_chunks),
        "exit_code": rc,
    }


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


def _run_http(data: dict, timeout: float) -> dict:
    """HTTP 节点：urllib.request；HTTPError 仍返回 status/body，网络错误抛 NODE_HTTP_FAILED。"""
    url = str(data.get("url") or "").strip()
    if not url:
        raise WorkflowError("NODE_HTTP_FAILED", "URL 为空")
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


def _run_llm_node(data: dict, timeout: float) -> dict:
    """使用节点自身的模型配置做一次单轮对话，返回 content / model / usage。"""
    prompt = str(data.get("prompt") or "").strip()
    attachments = [a for a in (data.get("attachments") or [])
                   if isinstance(a, dict) and str(a.get("value") or "").strip()]
    if not prompt and not attachments:
        raise WorkflowError("NODE_LLM_PROMPT_EMPTY", "AI 对话节点未配置提示词或附件")
    raw_temp = data.get("temperature")
    raw_tokens = data.get("max_tokens")
    try:
        result = llm_service.chat(
            prompt,
            system_prompt=str(data.get("system_prompt") or ""),
            model=str(data.get("model") or ""),
            base_url=str(data.get("base_url") or ""),
            api_key=str(data.get("api_key") or ""),
            temperature=_float_or(raw_temp, 0.7) if raw_temp not in (None, "") else None,
            max_tokens=int(_float_or(raw_tokens, 2048)) if raw_tokens not in (None, "") else None,
            timeout=timeout,
            attachments=attachments,
        )
    except llm_service.LLMError as e:
        raise WorkflowError(e.code or "NODE_LLM_FAILED", e.message or str(e)) from None
    return {
        "content": str(result.get("content") or ""),
        "model": str(result.get("model") or ""),
        "usage": result.get("usage") or {},
    }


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
    return f"wf::{run['workflow_id']}"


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
    workflow_id = str(run["workflow_id"])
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
    return {"path": rel.as_posix(), "filename": filename}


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


def _end_output(data: dict) -> dict:
    """结束节点输出：返回变量映射 / 返回文本（字符串中的 ${..} 已在插值阶段解析）。"""
    mode = str(data.get("return_mode") or "vars").strip().lower()
    if mode == "text":
        return {"text": str(data.get("return_text") or "")}
    out: dict = {}
    items = data.get("return_items")
    if isinstance(items, list):
        for it in items:
            if not isinstance(it, dict):
                continue
            name = str(it.get("name") or "").strip()
            if name:
                out[name] = it.get("value", "")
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
                 cancel_event) -> tuple[dict, dict, list[str]]:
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
        "cancel_event": cancel_event,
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
    base = copy.deepcopy(run.get("variables") or {})
    base.update(extra)
    sub_run, wf, order = _new_sub_run(
        f"{run['workflow_id']}::{label}", nodes, edges, base, run["cancel_event"])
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
    limit = max(1, int(_float_or(data.get("max_iterations"), 100)))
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
    concurrency = max(1, int(_float_or(data.get("concurrency"), 3)))
    results: list = [None] * len(items)

    def _work(i: int):
        if run["cancel_event"].is_set():
            raise WorkflowError("NODE_CANCELLED", "批处理已取消")
        return i, _run_subgraph(run, data, {
            "batch": {"index": i, "item": items[i], "length": len(items)},
        }, f"batch{i}")

    if items:
        with ThreadPoolExecutor(max_workers=min(concurrency, len(items))) as pool:
            for i, out in pool.map(_work, range(len(items))):
                results[i] = out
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


def _run_async_node(data: dict, run: dict) -> dict:
    task_id = uuid.uuid4().hex[:12]

    def _work() -> None:
        try:
            _run_subgraph(run, data, {"async": {"task_id": task_id}}, f"async{task_id}")
        except Exception:  # noqa: BLE001 —— 异步分支失败不影响主流程
            pass

    thread = threading.Thread(target=_work, name=f"wf-async-{task_id}", daemon=True)
    run.setdefault("async_threads", []).append(thread)
    thread.start()
    return {"task_id": task_id, "status": "running"}


_IF_NUM_OPS = {">", ">=", "<", "<="}


def _if_operand(raw, variables: dict):
    """选择器操作数：整段 ${...} 还原为原始类型，其余按 JSON 字面量再退回字符串。"""
    s = str(raw if raw is not None else "").strip()
    m = re.fullmatch(r"\$\{([^}]+)\}", s)
    if m:
        return _resolve_raw(m.group(1), variables)
    if not s:
        return ""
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
            return right in left or str(right) in left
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


_CODE_RESULT_MARKER = "__DBRESULT__"

# 代码节点主函数约定（对齐 coze）：JS `async function main()` / Python `def main()`
_MAIN_JS_RE = re.compile(r"\b(?:async\s+)?function\s+main\s*\(")
_MAIN_PY_RE = re.compile(r"^[ \t]*(?:async\s+)?def\s+main\s*\(", re.M)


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
        "class __DbParams__(dict):\n"
        "    def __getattr__(self, k):\n"
        "        try:\n"
        "            return self[k]\n"
        "        except KeyError:\n"
        "            raise AttributeError(k)\n"
        "params = __DbParams__(" + literal + ")\n"
        "__db_ret__ = main()\n"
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
        args = [sys.executable, "-c", code]
    try:
        proc = subprocess.Popen(
            args, cwd=str(project_root()),
            stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, encoding="utf-8", errors="replace",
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


def _execute_node(node: dict, data: dict, run: dict):
    ntype = str(node.get("type") or "")
    cancel_event = run["cancel_event"]
    if ntype == "start":
        return _start_output(data)
    if ntype == "end":
        return _end_output(data)
    if ntype == "code":
        return _run_code_node(data, _node_timeout(ntype, data), cancel_event)
    if ntype == "if":
        return _run_if_node(node, data, run)
    if ntype == "loop":
        return _run_loop_node(data, run)
    if ntype == "batch":
        return _run_batch_node(data, run)
    if ntype == "aggregate":
        return _run_aggregate_node(data)
    if ntype == "async_task":
        return _run_async_node(data, run)
    if ntype == "tool":
        return _run_tool_node(data, _node_timeout(ntype, data), cancel_event)
    if ntype == "command":
        return _run_command(data, _node_timeout(ntype, data), cancel_event)
    if ntype == "http":
        return _run_http(data, _node_timeout(ntype, data))
    if ntype == "llm":
        return _run_llm_node(data, _node_timeout(ntype, data))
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
    """Kahn 拓扑排序（保持节点声明顺序，结果稳定）。"""
    nodes = [n for n in (workflow.get("nodes") or [])
             if isinstance(n, dict) and isinstance(n.get("id"), str)]
    ids = [n["id"] for n in nodes]
    indeg = {nid: 0 for nid in ids}
    adj: dict[str, list[str]] = {nid: [] for nid in ids}
    for e in workflow.get("edges") or []:
        if not isinstance(e, dict):
            continue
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


def _execute_run(run: dict, workflow: dict, order: list[str], emit) -> None:
    nodes_by_id = {n["id"]: n for n in (workflow.get("nodes") or [])
                   if isinstance(n, dict) and isinstance(n.get("id"), str)}
    preds: dict[str, list[tuple[str, str]]] = {nid: [] for nid in order}
    for e in workflow.get("edges") or []:
        if isinstance(e, dict):
            src, dst = e.get("source"), e.get("target")
            if src in preds and dst in preds:
                preds[dst].append((src, str(e.get("sourceHandle") or "")))

    def _edge_active(src: str, handle: str) -> bool:
        """上游成功且（若上游是选择器）命中的分支与连线端口一致。"""
        src_rec = run["nodes"].get(src)
        if not src_rec or src_rec.get("status") != "success":
            return False
        src_node = nodes_by_id.get(src) or {}
        if str(src_node.get("type") or "") == "if":
            branch = (run.get("branches") or {}).get(src)
            if branch and (handle or "true") != branch:
                return False
        return True

    _emit_event(emit, "workflow.run.started", {
        "run_id": run["run_id"],
        "workflow_id": run["workflow_id"],
        "status": run["status"],
        "total": len(order),
    })

    failed = False
    cancelled = False
    stop_index = len(order)
    for idx, nid in enumerate(order):
        rec = run["nodes"][nid]
        if run["cancel_event"].is_set():
            cancelled = True
        if cancelled:
            rec["status"] = "skipped"
            rec["logs"].append("运行已取消，跳过")
            _emit_node(emit, run, rec)
            continue
        incoming = preds.get(nid, [])
        if incoming and not any(_edge_active(src, h) for src, h in incoming):
            rec["status"] = "skipped"
            rec["logs"].append("上游分支未命中，跳过")
            _emit_node(emit, run, rec)
            continue

        rec["status"] = "running"
        rec["started_at"] = _now()
        rec["finished_at"] = None
        rec["logs"].append("节点开始执行")
        _emit_node(emit, run, rec)
        node = nodes_by_id[nid]
        try:
            raw_data = node.get("data") if isinstance(node.get("data"), dict) else {}
            ntype = str(node.get("type") or "")
            # 容器节点的子画布保留到子运行中再插值（循环项/批处理项此时还不存在）
            if ntype in ("loop", "batch", "async_task") and isinstance(raw_data.get("body"), dict):
                data = _interpolate(
                    {k: v for k, v in raw_data.items() if k != "body"}, run["variables"])
                data["body"] = copy.deepcopy(raw_data["body"])
            else:
                data = _interpolate(raw_data, run["variables"])
            rec["input"] = copy.deepcopy(data)
            # 选择器需要原始类型做比较，保留 ${...} 交给节点内部解析
            exec_data = copy.deepcopy(raw_data) if str(node.get("type") or "") == "if" else data
            output = _execute_node(node, exec_data, run)
            rec["output"] = output
            rec["status"] = "success"
            rec["logs"].append("节点执行成功")
            run["variables"][nid] = output
        except WorkflowError as e:
            if e.code == "NODE_CANCELLED" or run["cancel_event"].is_set():
                rec["status"] = "cancelled"
                rec["error"] = {"code": "NODE_CANCELLED",
                                "message": e.message or "节点已取消"}
                rec["logs"].append(f"节点已取消：{e.code} {e.message}")
                cancelled = True
                run["cancel_event"].set()
            else:
                rec["status"] = "failed"
                rec["error"] = {"code": e.code, "message": e.message}
                rec["logs"].append(f"节点失败：{e.code} {e.message}")
                failed = True
        except Exception as e:  # noqa: BLE001 —— 任何异常都收敛为节点失败
            rec["status"] = "failed"
            rec["error"] = {"code": "NODE_FAILED", "message": str(e)}
            rec["logs"].append(f"节点失败：NODE_FAILED {e}")
            failed = True
        rec["finished_at"] = _now()
        _emit_node(emit, run, rec)
        if failed or cancelled:
            stop_index = idx + 1
            break

    for nid in order[stop_index:]:
        rec = run["nodes"][nid]
        if rec["status"] == "pending":
            rec["status"] = "skipped"
            rec["logs"].append("运行提前结束，跳过")
            _emit_node(emit, run, rec)

    # 异步任务：等待后台分支结束（避免运行结束后仍残留执行线程）
    for t in list(run.get("async_threads") or []):
        t.join(timeout=60)

    final_status = "failed" if failed else ("cancelled" if cancelled else "success")
    finished_at = _now()
    with _runs_lock:
        run["status"] = final_status
        run["finished_at"] = finished_at
    payload = {
        "run_id": run["run_id"],
        "workflow_id": run["workflow_id"],
        "status": final_status,
        "finished_at": finished_at,
    }
    if failed:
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
        raise WorkflowError("WORKFLOW_INVALID", "；".join(errors))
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
        "variables": {},
        "branches": {},
        "async_threads": [],
        "cancel_event": threading.Event(),
    }
    with _runs_lock:
        _runs[run_id] = run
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
    return {"ok": True}


def get_run_status(run_id):
    """返回运行记录深拷贝（不含 cancel_event）；不存在返回 None。"""
    with _runs_lock:
        run = _runs.get(str(run_id or ""))
        if run is None:
            return None
        return {
            "run_id": run["run_id"],
            "workflow_id": run["workflow_id"],
            "status": run["status"],
            "started_at": run["started_at"],
            "finished_at": run["finished_at"],
            "nodes": {nid: _node_snapshot(rec) for nid, rec in run["nodes"].items()},
            "variables": copy.deepcopy(run["variables"]),
        }


def has_active_run(workflow_id) -> bool:
    """该工作流是否有运行中的任务（定时调度到点时用于跳过重复触发）。"""
    wid = str(workflow_id or "")
    with _runs_lock:
        return any(r["workflow_id"] == wid and r["status"] == "running"
                   for r in _runs.values())


def list_runs(workflow_id=None) -> list:
    """最近运行摘要（按 started_at 倒序），可按工作流过滤。"""
    wid = str(workflow_id).strip() if workflow_id else None
    with _runs_lock:
        runs = [r for r in _runs.values()
                if wid is None or r["workflow_id"] == wid]
        runs.sort(key=lambda r: r["started_at"], reverse=True)
        return [{
            "run_id": r["run_id"],
            "workflow_id": r["workflow_id"],
            "status": r["status"],
            "started_at": r["started_at"],
            "finished_at": r["finished_at"],
        } for r in runs]
