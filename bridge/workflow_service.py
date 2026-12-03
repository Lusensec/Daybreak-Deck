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
  start 节点恰好一个、节点 id 唯一、边两端节点存在、无环（Kahn）、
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
from datetime import datetime, timezone
from pathlib import Path

from . import browser_automation, execute_service, menu_service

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
        "nodes": [{
            "id": uuid.uuid4().hex[:8],
            "type": "start",
            "x": _START_X,
            "y": _START_Y,
            "data": {},
        }],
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

    # 开始节点恰好一个
    start_count = sum(
        1 for n in raw_nodes if isinstance(n, dict) and n.get("type") == "start")
    if start_count != 1:
        errors.append(f"必须恰好一个开始节点（当前 {start_count} 个）")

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


def _resolve_var(ref: str, variables: dict) -> str:
    """解析 ${nodeId.field}（field 支持 a.b 嵌套），缺失时抛 VAR_NOT_FOUND。"""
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
    return _stringify(value)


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
        "output": copy.deepcopy(rec.get("output")),
        "error": copy.deepcopy(rec.get("error")),
        "logs": list(rec.get("logs") or []),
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
    return {
        "stdout": "".join(out_chunks),
        "stderr": "".join(err_chunks),
        "exit_code": proc.returncode,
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


def _execute_node(node: dict, data: dict, run: dict):
    ntype = str(node.get("type") or "")
    cancel_event = run["cancel_event"]
    if ntype in ("start", "end"):
        return {}
    if ntype == "tool":
        return _run_tool_node(data, _node_timeout(ntype, data), cancel_event)
    if ntype == "command":
        return _run_command(data, _node_timeout(ntype, data), cancel_event)
    if ntype == "http":
        return _run_http(data, _node_timeout(ntype, data))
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
    preds: dict[str, list[str]] = {nid: [] for nid in order}
    for e in workflow.get("edges") or []:
        if isinstance(e, dict):
            src, dst = e.get("source"), e.get("target")
            if src in preds and dst in preds:
                preds[dst].append(src)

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
        if any(run["nodes"][p]["status"] in ("failed", "skipped", "cancelled")
               for p in preds.get(nid, [])):
            rec["status"] = "skipped"
            rec["logs"].append("前驱节点未成功，跳过")
            _emit_node(emit, run, rec)
            continue

        rec["status"] = "running"
        rec["logs"].append("节点开始执行")
        _emit_node(emit, run, rec)
        node = nodes_by_id[nid]
        try:
            raw_data = node.get("data") if isinstance(node.get("data"), dict) else {}
            data = _interpolate(raw_data, run["variables"])
            output = _execute_node(node, data, run)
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


def run_workflow(workflow_id, emit=None) -> str:
    """校验后创建运行记录并启动后台线程，立即返回 run_id。"""
    wf = get_workflow(workflow_id)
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
                "output": None,
                "error": None,
                "logs": [],
            }
            for nid in order
        },
        "variables": {},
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
