"""Daybreak Deck —— 桥接服务（内置 HTTP 服务，仅 127.0.0.1；v2.1.4 起零第三方框架）。

目标态：
  Python 单进程内
  ├─ ThreadingHTTPServer (thread) 127.0.0.1:48765   ← 标准库，无 FastAPI/uvicorn/WebSocket
  │   ├─ /api/rpc    命令请求-响应（token 鉴权）
  │   ├─ /api/events SSE 事件推送（menu.changed / settings.changed / shortcut.changed）
  │   └─ /*          web/dist 静态资源 + SPA 兜底
  └─ 各 service（menu / execute / dialog / shortcut / settings / update）

启动：python -m bridge.main
冒烟：python -m bridge.smoke  （另起进程）
"""
from __future__ import annotations

import asyncio
import logging
import os
import re
import socket
import subprocess
import sys
import threading
import time
import uuid
from http.server import ThreadingHTTPServer
from pathlib import Path
from typing import Optional

from . import token as _token_mod
from .server import (BridgeBus, BridgeError, make_server, serve_in_thread, wait_ready)
from .menu_service import (list_menus, add_menu, delete_menu, rename_menu, rename_nav,
                           add_nav, delete_nav,
                          reorder_menus, reorder_navs,
                          set_fixed_visible, list_fixed_visible,
                          add_tool, delete_tool, list_tools, changed_snapshot,
                          update_tool, reorder_tools, home_tool_add, home_tool_remove,
                          MenuError)
from .dialog_service import pick_file, pick_folder, DialogError
from .execute_service import (run_tool, tool_grid, open_tool_folder,
                              home_tools_detailed, ToolError)
from .update_service import (
    APP_VERSION,
    UpdateError,
    check_update,
    pick_installer_asset,
    download_installer,
    start_install,
    get_repo,
    get_source,
    get_update_record_content,
    save_repo,
    save_source,
)
from .shortcut_service import get_shortcuts, set_shortcuts, ShortcutError
from . import llm_service as _llm_service
from . import prompt_service as _prompt_service
from . import mcp_service as _mcp_service
from .workflow_service import (list_workflows, get_workflow, create_workflow,
                               save_workflow, rename_workflow, delete_workflow,
                               list_groups, create_group, rename_group,
                               set_group_color, reorder_groups, delete_group,
                               validate_workflow, run_workflow, cancel_run,
                               pause_run, resume_run,
                               get_run_status, list_runs, list_running_workflows,
                               debug_node, WorkflowError)
from . import node_schema
from . import workflow_agent_service
from . import workflow_chat_service
from . import agent_profile_service
from . import agent_chat_service
from . import browser_profile_service
from . import browser_extension_service
from . import agent_service
from . import schedule_service
from . import plugin_service
from . import mcp_client
from . import subagent_service
from . import global_variable_service
from . import knowledge_service
from . import skill_service
from . import memory_service
from . import skill_market
from . import mcp_market
from . import backup_service
from . import canvas_assets_service
from .tray import start_tray

# ---- 端口探测（48765..48770）：五端口段避开常见的 8xxx 服务段，降低与本机/局域网程序的冲突概率 ----
_BASE_PORT = 48765
_MAX_RETRY = 5
_ACTIVE_PORT = _BASE_PORT  # 实际监听端口（start_bridge 写入；mcp.info 拼接端点）
# v3.1.28：当前 HTTP 服务实例 + 监听地址（network_share 切换时 _restart_http_server 重建）
_http_srv: Optional[ThreadingHTTPServer] = None
_http_host: str = "127.0.0.1"

# ---- v2.0.14 启动计时：各阶段耗时（ms）打 [perf] 行进 daybreak.log（启动优化的数据基线）----
_PERF_T0 = time.perf_counter()

# ---- v2.3.6 系统级全局热键：前端整表下发 → 暂存后 PostMessage 到 UI 线程注册 ----
_HOTKEY_APPLY_MSG = 0x0400 + 102
_PENDING_HOTKEYS: list = []          # 待注册批次列表（UI 线程处理时取最后一批）
_PENDING_HOTKEYS_LOCK = threading.Lock()


def _perf(stage: str) -> None:
    print(f"[perf] {stage} {int((time.perf_counter() - _PERF_T0) * 1000)}ms")


def find_free_port(base: int = _BASE_PORT, retries: int = _MAX_RETRY) -> int:
    for offset in range(retries):
        port = base + offset
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            try:
                s.bind(("127.0.0.1", port))
                return port
            except OSError:
                continue
    raise RuntimeError(f"no free port in {base}..{base + retries - 1}")


# ---- 全局实例 ----
_bus = BridgeBus()
_current_port: Optional[int] = None


def _register_builtin_commands() -> None:
    """内置命令（echo / ping），作为前端冒烟路径。"""

    async def echo(payload: dict, _ws) -> dict:
        # 原样回传，便于前端验证请求-响应匹配
        return {"echo": payload, "ts": int(time.time())}

    _bus.register("echo", echo)
    _bus.register("ping", lambda p, w: _ping_handler(p, w))

    async def _ping_handler(payload: dict, _ws) -> dict:
        return {"pong": True}

    # ---- 工具执行 / 网格（本机执行层，新数据模型：config 菜单/导航/工具）----
    def _tool_call(fn, *a, **kw):
        try:
            return fn(*a, **kw)
        except (ToolError, MenuError) as e:  # MenuError：菜单被删等（前端据 MENU_NOT_FOUND 提示）
            raise BridgeError(e.code, e.message)

    async def _tool_run(p, _ws) -> dict:
        r = await asyncio.to_thread(_tool_call, run_tool,
                                    str(p.get("menu", "")), str(p.get("name", "")))
        await _bus.broadcast("menu.changed", changed_snapshot())
        return r

    async def _tool_grid(p, _ws) -> dict:
        return _tool_call(tool_grid, str(p.get("menu", "")), str(p.get("nav", "首页")))

    _bus.register("tool.run", _tool_run)
    _bus.register("tool.grid", _tool_grid)

    # ---- 菜单/导航/工具 CRUD（同步文件操作，MenuError → BridgeError）----
    def _menu_call(fn, *a, **kw):
        try:
            return fn(*a, **kw)
        except MenuError as e:
            raise BridgeError(e.code, e.message)

    async def _menu_add(p, _ws):
        # 新模型：菜单栏不再需要 工具文件夹路径（menu_path 参数忽略，只取 名称+颜色+导航）
        _menu_call(add_menu, str(p.get("name", "")), str(p.get("menu_color", "")),
                   p.get("navigation") or None)
        await _bus.broadcast("menu.changed", changed_snapshot())
        return {"ok": True}

    async def _menu_remove(p, _ws):
        _menu_call(delete_menu, str(p.get("name", "")))
        await _bus.broadcast("menu.changed", changed_snapshot())
        return {"ok": True}

    async def _menu_add_nav(p, _ws):
        _menu_call(add_nav, str(p.get("menu", "")), str(p.get("nav", "")))
        await _bus.broadcast("menu.changed", changed_snapshot())
        return {"ok": True}

    async def _menu_remove_nav(p, _ws):
        _menu_call(delete_nav, str(p.get("menu", "")), str(p.get("nav", "")))
        await _bus.broadcast("menu.changed", changed_snapshot())
        return {"ok": True}

    async def _menu_rename(p, _ws):
        # 菜单栏改名（新模型：结构即数据，只改 config 键）
        r = _menu_call(rename_menu, str(p.get("name", "")), str(p.get("new_name", "")))
        await _bus.broadcast("menu.changed", changed_snapshot())
        return r

    async def _menu_rename_nav(p, _ws):
        # 导航栏改名（新模型：重命名 导航键，其工具数组随键移动）
        r = _menu_call(rename_nav, str(p.get("menu", "")), str(p.get("nav", "")),
                       str(p.get("new_name", "")))
        await _bus.broadcast("menu.changed", changed_snapshot())
        return r

    async def _menu_add_tool(p, _ws):
        _menu_call(add_tool, str(p.get("name", "")), str(p.get("path", "")),
                   str(p.get("menu", "")), str(p.get("use", "")),
                   str(p.get("run_type", "直接打开")), str(p.get("command", "")),
                   str(p.get("remark", "")),
                   str(p["icon_source"]) if p.get("icon_source") else None)
        await _bus.broadcast("menu.changed", changed_snapshot())
        return {"ok": True}

    async def _menu_remove_tool(p, _ws):
        _menu_call(delete_tool, str(p.get("menu", "")), str(p.get("name", "")))
        await _bus.broadcast("menu.changed", changed_snapshot())
        return {"ok": True}

    async def _menu_list(p, _ws):
        # menus 带 menu_visible（用户菜单栏显隐）；fixed_visible 为固定菜单栏显隐表
        return {"menus": _menu_call(list_menus), "fixed_visible": _menu_call(list_fixed_visible)}

    async def _menu_list_tools(p, _ws):
        return {"tools": _menu_call(list_tools, str(p.get("menu", "")))}

    async def _menu_reorder(p, _ws) -> dict:
        # 拖拽重排用户菜单栏：order = 全部菜单名的新排列
        order = [str(x) for x in (p.get("order") or [])]
        r = _menu_call(reorder_menus, order)
        await _bus.broadcast("menu.changed", changed_snapshot())
        return r

    async def _menu_reorder_nav(p, _ws) -> dict:
        # 拖拽重排某菜单下的导航栏：order = 该菜单导航名的新排列
        order = [str(x) for x in (p.get("order") or [])]
        r = _menu_call(reorder_navs, str(p.get("menu", "")), order)
        await _bus.broadcast("menu.changed", changed_snapshot())
        return r

    # ---- 固定菜单栏显隐（固定菜单右键：config.json 参数 1 显示 / 0 隐藏）----
    async def _menu_set_fixed_visible(p, _ws):
        r = _menu_call(set_fixed_visible, str(p.get("name", "")), bool(p.get("visible", True)))
        await _bus.broadcast("menu.changed", changed_snapshot())
        return r

    _bus.register("menu.set_fixed_visible", _menu_set_fixed_visible)

    _bus.register("menu.add", _menu_add)
    _bus.register("menu.remove", _menu_remove)
    _bus.register("menu.rename", _menu_rename)
    _bus.register("menu.add_nav", _menu_add_nav)
    _bus.register("menu.remove_nav", _menu_remove_nav)
    _bus.register("menu.rename_nav", _menu_rename_nav)
    _bus.register("menu.add_tool", _menu_add_tool)
    _bus.register("menu.remove_tool", _menu_remove_tool)
    _bus.register("menu.list", _menu_list)
    _bus.register("menu.list_tools", _menu_list_tools)
    _bus.register("menu.reorder", _menu_reorder)
    _bus.register("menu.reorder_nav", _menu_reorder_nav)

    # ---- v2.2.5：工具右键（编辑/排序/打开所在文件夹）+ 首页固定 ----
    async def _tool_update(p, _ws) -> dict:
        # 只改传入的字段；改名/改启动方式走与 add_tool 相同的校验
        r = await asyncio.to_thread(_menu_call, update_tool, str(p.get("menu", "")),
                                    str(p.get("name", "")),
                                    new_name=str(p["new_name"]) if p.get("new_name") else None,
                                    new_path=str(p["new_path"]) if p.get("new_path") else None,
                                    run_type=str(p["run_type"]) if p.get("run_type") else None,
                                    command=str(p["command"]) if p.get("command") is not None else None,
                                    remark=str(p["remark"]) if p.get("remark") is not None else None,
                                    icon_source=str(p["icon_source"]) if p.get("icon_source") is not None else None,
                                    use=str(p["use"]) if p.get("use") else None)
        await _bus.broadcast("menu.changed", changed_snapshot())
        return r

    async def _tool_reorder(p, _ws) -> dict:
        order = [str(x) for x in (p.get("order") or [])]
        r = await asyncio.to_thread(_menu_call, reorder_tools,
                                    str(p.get("menu", "")), str(p.get("nav", "")), order)
        await _bus.broadcast("menu.changed", changed_snapshot())
        return r

    async def _tool_open_folder(p, _ws) -> dict:
        return await asyncio.to_thread(_tool_call, open_tool_folder,
                                       str(p.get("menu", "")), str(p.get("name", "")))

    async def _home_get(_p, _ws) -> dict:
        return {"tools": await asyncio.to_thread(_tool_call, home_tools_detailed)}

    async def _home_add(p, _ws) -> dict:
        r = await asyncio.to_thread(_menu_call, home_tool_add,
                                    str(p.get("menu", "")), str(p.get("name", "")))
        await _bus.broadcast("menu.changed", changed_snapshot())
        return r

    async def _home_remove(p, _ws) -> dict:
        r = await asyncio.to_thread(_menu_call, home_tool_remove,
                                    str(p.get("menu", "")), str(p.get("name", "")))
        await _bus.broadcast("menu.changed", changed_snapshot())
        return r

    _bus.register("tool.update", _tool_update)
    _bus.register("tool.reorder", _tool_reorder)
    _bus.register("tool.open_folder", _tool_open_folder)
    _bus.register("home.tools.get", _home_get)
    _bus.register("home.tools.add", _home_add)
    _bus.register("home.tools.remove", _home_remove)

    # ---- 工作流画布存储（data/workflows/<uuid>.json，同步文件操作 → to_thread）----
    def _workflow_call(fn, *a, **kw):
        try:
            return fn(*a, **kw)
        except WorkflowError as e:
            raise BridgeError(e.code, e.message)

    async def _workflow_list(_p, _ws) -> dict:
        return {"workflows": await asyncio.to_thread(_workflow_call, list_workflows)}

    async def _workflow_get(p, _ws) -> dict:
        wf = await asyncio.to_thread(_workflow_call, get_workflow, str(p.get("id", "")))
        return {"workflow": wf}

    async def _workflow_create(p, _ws) -> dict:
        wf = await asyncio.to_thread(_workflow_call, create_workflow, str(p.get("name", "")))
        await _bus.broadcast("workflow.changed", {
            "id": str(wf.get("id", "")),
            "revision": int(wf.get("revision") or 1),
            "source": "user",
        })
        return {"workflow": wf}

    async def _workflow_save(p, _ws) -> dict:
        wf = await asyncio.to_thread(
            _workflow_call, save_workflow, p.get("workflow"),
            strict=True, expected_revision=p.get("expected_revision"))
        await _bus.broadcast("workflow.changed", {
            "id": str(wf.get("id", "")),
            "revision": int(wf.get("revision") or 1),
            "source": "user",
        })
        return {"ok": True, "workflow": wf}

    async def _workflow_autosave(p, _ws) -> dict:
        # 自动保存：允许编辑中间态，且不广播 workflow.changed，避免列表频繁刷新
        wf = await asyncio.to_thread(
            _workflow_call, save_workflow, p.get("workflow"),
            strict=False, expected_revision=p.get("expected_revision"))
        # 自动保存频率高，只回传版本信息，避免每次传输整份画布
        return {
            "ok": True,
            "updated_at": str(wf.get("updated_at", "")),
            "revision": int(wf.get("revision") or 1),
        }

    async def _workflow_rename(p, _ws) -> dict:
        wf = await asyncio.to_thread(_workflow_call, rename_workflow,
                                     str(p.get("id", "")), str(p.get("name", "")))
        await _bus.broadcast("workflow.changed", {
            "id": str(wf.get("id", "")),
            "revision": int(wf.get("revision") or 1),
            "source": "user",
        })
        return {
            "ok": True,
            "id": str(wf.get("id", "")),
            "name": str(wf.get("name", "")),
            "revision": int(wf.get("revision") or 1),
        }

    async def _workflow_delete(p, _ws) -> dict:
        await asyncio.to_thread(_workflow_call, delete_workflow, str(p.get("id", "")))
        # 工作流删除后其定时配置一并清理（失败不影响删除结果）
        try:
            await asyncio.to_thread(schedule_service.delete_schedule, str(p.get("id", "")))
        except Exception:
            pass
        await _bus.broadcast("workflow.changed", {"id": str(p.get("id", ""))})
        return {"ok": True}

    async def _workflow_validate(p, _ws) -> dict:
        errors = await asyncio.to_thread(validate_workflow, p.get("workflow"))
        return {"ok": not errors, "errors": errors}

    async def _workflow_group_list(p, _ws) -> dict:
        return {"groups": await asyncio.to_thread(
            _workflow_call, list_groups)}

    async def _workflow_group_create(p, _ws) -> dict:
        group = await asyncio.to_thread(
            _workflow_call, create_group, str(p.get("name", "")), str(p.get("color", "")))
        await _bus.broadcast("workflow.group.changed", {"source": "user"})
        return {"group": group}

    async def _workflow_group_rename(p, _ws) -> dict:
        group = await asyncio.to_thread(
            _workflow_call, rename_group, str(p.get("id", "")), str(p.get("name", "")))
        await _bus.broadcast("workflow.group.changed", {"id": group["id"], "source": "user"})
        return {"group": group}

    async def _workflow_group_color(p, _ws) -> dict:
        group = await asyncio.to_thread(
            _workflow_call, set_group_color, str(p.get("id", "")), str(p.get("color", "")))
        await _bus.broadcast("workflow.group.changed", {"id": group["id"], "source": "user"})
        return {"group": group}

    async def _workflow_group_reorder(p, _ws) -> dict:
        groups = await asyncio.to_thread(
            _workflow_call, reorder_groups, p.get("order") or [])
        await _bus.broadcast("workflow.group.changed", {"source": "user"})
        return {"groups": groups}

    async def _workflow_group_delete(p, _ws) -> dict:
        result = await asyncio.to_thread(
            _workflow_call, delete_group, str(p.get("id", "")))
        await _bus.broadcast("workflow.group.changed", {"id": str(p.get("id", "")),
                                                        "source": "user"})
        await _bus.broadcast("workflow.changed", {"source": "user"})
        return result

    async def _workflow_node_schema(_p, _ws) -> dict:
        # 节点定义单一来源：前端节点面板与画布 Agent 都从这里读取。
        return await asyncio.to_thread(node_schema.as_api)

    async def _workflow_agent_apply(p, _ws) -> dict:
        try:
            result = await asyncio.to_thread(
                workflow_agent_service.apply_proposal,
                str(p.get("id", "")),
                str(p.get("session_id", "")),
                str(p.get("proposal_id", "")),
                p.get("expected_revision"),
            )
        except workflow_chat_service.WorkflowChatError as e:
            raise BridgeError(e.code, e.message) from None
        await _bus.broadcast("workflow.changed", {
            "id": str(p.get("id", "")),
            "revision": int(result.get("revision") or 1),
            "source": "agent",
        })
        return result

    async def _workflow_agent_undo(p, _ws) -> dict:
        try:
            result = await asyncio.to_thread(
                workflow_agent_service.undo_last,
                str(p.get("id", "")),
                p.get("expected_revision"),
                str(p.get("session_id", "")),
            )
        except workflow_chat_service.WorkflowChatError as e:
            raise BridgeError(e.code, e.message) from None
        await _bus.broadcast("workflow.changed", {
            "id": str(p.get("id", "")),
            "revision": int(result.get("revision") or 1),
            "source": "agent",
        })
        return result

    # ---- 工作流执行：handler 只启动后台线程并立即返回 run_id ----
    async def _workflow_run(p, _ws) -> dict:
        run_id = await asyncio.to_thread(
            _workflow_call, run_workflow, str(p.get("id", "")), _bus.emit,
            p.get("inputs") if isinstance(p.get("inputs"), dict) else None)
        return {"run_id": run_id}

    async def _workflow_run_now(p, _ws) -> dict:
        """手动「立即运行」：与定时触发同一 emit 通道，前端运行日志弹窗可订阅到完整过程。"""
        run_id = await asyncio.to_thread(
            _workflow_call, run_workflow, str(p.get("id", "")), _bus.emit,
            p.get("inputs") if isinstance(p.get("inputs"), dict) else None)
        return {"run_id": run_id}

    async def _workflow_cancel(p, _ws) -> dict:
        return await asyncio.to_thread(
            _workflow_call, cancel_run, str(p.get("run_id", "")))

    async def _workflow_pause(p, _ws) -> dict:
        return await asyncio.to_thread(
            _workflow_call, pause_run,
            str(p.get("run_id", "")),
            p.get("node_id") if p.get("node_id") else None,
            str(p.get("reason", "")),
            str(p.get("actor", "user")),
        )

    async def _workflow_resume(p, _ws) -> dict:
        return await asyncio.to_thread(
            _workflow_call, resume_run,
            str(p.get("run_id", "")),
            str(p.get("actor", "user")),
        )

    async def _workflow_status(p, _ws) -> dict:
        run_id = str(p.get("run_id") or "").strip()
        if run_id:
            run = await asyncio.to_thread(get_run_status, run_id)
        else:
            wid = str(p.get("id") or "").strip()
            if not wid:
                return {"run": None}
            runs = await asyncio.to_thread(list_runs, wid)
            run = await asyncio.to_thread(get_run_status, runs[0]["run_id"]) if runs else None
        return {"run": run}

    async def _workflow_running_list(_p, _ws) -> dict:
        # 只读：运行中工作流 id 快照（前端重载后重建工作流「运行中」黄点），
        # 读 _runs 注册表即返回，已加入 server.UNTETHERED_COMMANDS 免全局写锁排队
        ids = await asyncio.to_thread(list_running_workflows)
        return {"running": ids}

    _bus.register("workflow.list", _workflow_list)
    _bus.register("workflow.get", _workflow_get)
    _bus.register("workflow.create", _workflow_create)
    _bus.register("workflow.save", _workflow_save)
    _bus.register("workflow.autosave", _workflow_autosave)
    _bus.register("workflow.rename", _workflow_rename)
    _bus.register("workflow.delete", _workflow_delete)
    _bus.register("workflow.validate", _workflow_validate)
    _bus.register("workflow.group.list", _workflow_group_list)
    _bus.register("workflow.group.create", _workflow_group_create)
    _bus.register("workflow.group.rename", _workflow_group_rename)
    _bus.register("workflow.group.color", _workflow_group_color)
    _bus.register("workflow.group.reorder", _workflow_group_reorder)
    _bus.register("workflow.group.delete", _workflow_group_delete)
    _bus.register("workflow.node_schema", _workflow_node_schema)

    async def _workflow_agent_draft(p, _ws) -> dict:
        # 该工作流当前 draft 的建议单与撤销可用性（Agent 详情页「工作流」视图）
        try:
            return await asyncio.to_thread(
                workflow_agent_service.draft_view, str(p.get("id", "")))
        except workflow_chat_service.WorkflowChatError as e:
            raise BridgeError(e.code, e.message) from None

    _bus.register("workflow.agent.draft", _workflow_agent_draft)
    _bus.register("workflow.agent.apply", _workflow_agent_apply)
    _bus.register("workflow.agent.undo", _workflow_agent_undo)
    _bus.register("workflow.run", _workflow_run)
    _bus.register("workflow.run_now", _workflow_run_now)
    _bus.register("workflow.cancel", _workflow_cancel)
    _bus.register("workflow.pause", _workflow_pause)
    _bus.register("workflow.resume", _workflow_resume)
    _bus.register("workflow.status", _workflow_status)
    _bus.register("workflow.running.list", _workflow_running_list)

    async def _workflow_node_debug(p, _ws) -> dict:
        return await asyncio.to_thread(
            _workflow_call, debug_node,
            str(p.get("run_id", "")), str(p.get("node_id", "")))

    _bus.register("workflow.node_debug", _workflow_node_debug)

    # ---- 全局 Agent 定义库（data/agents；与画布 Agent、Agent 节点共用定义）----
    def _agent_call(fn, *a, **kw):
        try:
            return fn(*a, **kw)
        except (agent_profile_service.AgentProfileError,
                agent_chat_service.AgentChatError) as e:
            raise BridgeError(e.code, e.message)

    async def _agent_list(_p, _ws) -> dict:
        return {"agents": await asyncio.to_thread(
            _agent_call, agent_profile_service.list_agents)}

    async def _agent_get(p, _ws) -> dict:
        return {"agent": await asyncio.to_thread(
            _agent_call, agent_profile_service.get_agent, str(p.get("id", "")))}

    async def _agent_create(p, _ws) -> dict:
        agent = await asyncio.to_thread(
            _agent_call, agent_profile_service.create_agent, str(p.get("name", "")))
        await _bus.broadcast("agent.changed", {
            "id": str(agent.get("id", "")), "source": "user"})
        return {"agent": agent}

    async def _agent_save(p, _ws) -> dict:
        agent = await asyncio.to_thread(
            _agent_call, agent_profile_service.save_agent,
            p.get("agent"), p.get("expected_revision"))
        await _bus.broadcast("agent.changed", {
            "id": str(agent.get("id", "")), "source": "user"})
        return {"ok": True, "agent": agent}

    async def _agent_delete(p, _ws) -> dict:
        aid = str(p.get("id", ""))
        result = await asyncio.to_thread(
            _agent_call, agent_profile_service.delete_agent, aid)
        # 连带清理该 Agent 的专属记忆（全局共享记忆保留）
        try:
            await asyncio.to_thread(memory_service.delete_agent, aid)
        except Exception:  # noqa: BLE001 —— 记忆清理失败不阻塞 Agent 删除
            pass
        await _bus.broadcast("agent.changed", {"id": aid, "source": "user"})
        return result

    async def _agent_duplicate(p, _ws) -> dict:
        agent = await asyncio.to_thread(
            _agent_call, agent_profile_service.duplicate_agent,
            str(p.get("id", "")), str(p.get("name", "")))
        await _bus.broadcast("agent.changed", {
            "id": str(agent.get("id", "")), "source": "user"})
        return {"agent": agent}

    async def _agent_usage(p, _ws) -> dict:
        return await asyncio.to_thread(
            _agent_call, agent_profile_service.usage, str(p.get("id", "")))

    async def _agent_usage_stats(p, _ws) -> dict:
        return await asyncio.to_thread(
            _agent_call, agent_chat_service.usage_stats, str(p.get("id", "")))

    async def _agent_group_list(p, _ws) -> dict:
        return {"groups": await asyncio.to_thread(
            _agent_call, agent_profile_service.list_groups)}

    async def _agent_group_create(p, _ws) -> dict:
        group = await asyncio.to_thread(
            _agent_call, agent_profile_service.create_group,
            str(p.get("name", "")), str(p.get("color", "")))
        await _bus.broadcast("agent.group.changed", {"source": "user"})
        return {"group": group}

    async def _agent_group_rename(p, _ws) -> dict:
        group = await asyncio.to_thread(
            _agent_call, agent_profile_service.rename_group,
            str(p.get("id", "")), str(p.get("name", "")))
        await _bus.broadcast("agent.group.changed", {"id": group["id"], "source": "user"})
        return {"group": group}

    async def _agent_group_color(p, _ws) -> dict:
        group = await asyncio.to_thread(
            _agent_call, agent_profile_service.set_group_color,
            str(p.get("id", "")), str(p.get("color", "")))
        await _bus.broadcast("agent.group.changed", {"id": group["id"], "source": "user"})
        return {"group": group}

    async def _agent_group_reorder(p, _ws) -> dict:
        groups = await asyncio.to_thread(
            _agent_call, agent_profile_service.reorder_groups, p.get("order") or [])
        await _bus.broadcast("agent.group.changed", {"source": "user"})
        return {"groups": groups}

    async def _agent_group_delete(p, _ws) -> dict:
        result = await asyncio.to_thread(
            _agent_call, agent_profile_service.delete_group, str(p.get("id", "")))
        await _bus.broadcast("agent.group.changed", {"id": str(p.get("id", "")),
                                                     "source": "user"})
        await _bus.broadcast("agent.changed", {"source": "user"})
        return result

    async def _agent_chat(p, _ws) -> dict:
        # 模型调用可能持续数十秒：不占全局写锁（见 server.UNTETHERED_COMMANDS）
        request_id = str(p.get("request_id") or uuid.uuid4().hex)

        def _sink(event: str, payload: dict) -> None:
            # emit 线程安全；asyncio.to_thread 的工作线程可直接调用
            _bus.emit(f"agent.chat.{event}", payload)

        try:
            return await asyncio.to_thread(
                agent_chat_service.chat,
                str(p.get("id", "")),
                str(p.get("message", "")),
                str(p.get("session_id", "")),
                p.get("options"),
                p.get("attachments"),
                p.get("context"),
                p.get("skills"),
                p.get("context_files"),
                request_id,
                _sink,
            )
        except (agent_profile_service.AgentProfileError,
                agent_chat_service.AgentChatError) as e:
            raise BridgeError(e.code, e.message) from None

    async def _agent_chat_resume(p, _ws) -> dict:
        # 断点续跑（「继续」）：与 agent.chat 同样不占全局写锁，可能持续数十秒
        request_id = str(p.get("request_id") or uuid.uuid4().hex)

        def _sink(event: str, payload: dict) -> None:
            _bus.emit(f"agent.chat.{event}", payload)

        try:
            return await asyncio.to_thread(
                agent_chat_service.resume,
                str(p.get("id", "")),
                str(p.get("session_id", "")),
                request_id,
                _sink,
            )
        except (agent_profile_service.AgentProfileError,
                agent_chat_service.AgentChatError) as e:
            raise BridgeError(e.code, e.message) from None
        """agent.chat.* 事件广播（排队任务的自动接力/自动启动也走同一事件流）。"""
        _bus.emit(f"agent.chat.{event}", payload)

    async def _agent_chat_enqueue(p, _ws) -> dict:
        # 入队即返回（不阻塞 RPC）；会话空闲时后台线程自动启动该任务并接力队列
        try:
            return await asyncio.to_thread(
                agent_chat_service.enqueue,
                str(p.get("id", "")),
                str(p.get("message", "")),
                str(p.get("session_id", "")),
                p.get("options"),
                p.get("attachments"),
                p.get("context"),
                p.get("skills"),
                p.get("context_files"),
                str(p.get("request_id") or uuid.uuid4().hex),
                bool(p.get("front", False)),
                _chat_sink,
            )
        except (agent_profile_service.AgentProfileError,
                agent_chat_service.AgentChatError) as e:
            raise BridgeError(e.code, e.message) from None

    async def _agent_chat_queue_list(p, _ws) -> dict:
        return {"queue": await asyncio.to_thread(
            _agent_call, agent_chat_service.queue_list,
            str(p.get("id", "")), str(p.get("session_id", "")),
            p.get("context"))}

    async def _agent_chat_queue_remove(p, _ws) -> dict:
        return await asyncio.to_thread(
            _agent_call, agent_chat_service.queue_remove,
            str(p.get("id", "")), str(p.get("request_id", "")),
            str(p.get("session_id", "")), p.get("context"))

    async def _agent_session(p, _ws) -> dict:
        # limit/before：前端 10 条/页懒加载（before = 已取「最近端」条数）；不传则全量
        return await asyncio.to_thread(
            _agent_call, agent_chat_service.get_session,
            str(p.get("id", "")), str(p.get("session_id", "")),
            p.get("limit"), int(p.get("before") or 0))

    async def _agent_sessions_list(p, _ws) -> dict:
        return {"sessions": await asyncio.to_thread(
            _agent_call, agent_chat_service.list_sessions, str(p.get("id", "")))}

    async def _agent_session_reset(p, _ws) -> dict:
        return await asyncio.to_thread(
            _agent_call, agent_chat_service.reset_session,
            str(p.get("id", "")), str(p.get("session_id", "")))

    async def _agent_session_rename(p, _ws) -> dict:
        return await asyncio.to_thread(
            _agent_call, agent_chat_service.rename_session,
            str(p.get("id", "")), str(p.get("session_id", "")),
            str(p.get("title", "")))

    async def _agent_session_autoname(p, _ws) -> dict:
        # AI 命名需模型调用（数秒内），与重置/改名一样放工作线程
        return await asyncio.to_thread(
            _agent_call, agent_chat_service.auto_title_session,
            str(p.get("id", "")), str(p.get("session_id", "")))

    _bus.register("agent.list", _agent_list)
    _bus.register("agent.get", _agent_get)
    _bus.register("agent.create", _agent_create)
    _bus.register("agent.save", _agent_save)
    _bus.register("agent.delete", _agent_delete)
    _bus.register("agent.duplicate", _agent_duplicate)
    _bus.register("agent.usage", _agent_usage)
    _bus.register("agent.usage.stats", _agent_usage_stats)
    _bus.register("agent.group.list", _agent_group_list)
    _bus.register("agent.group.create", _agent_group_create)
    _bus.register("agent.group.rename", _agent_group_rename)
    _bus.register("agent.group.color", _agent_group_color)
    _bus.register("agent.group.reorder", _agent_group_reorder)
    _bus.register("agent.group.delete", _agent_group_delete)
    _bus.register("agent.chat", _agent_chat)
    _bus.register("agent.chat.resume", _agent_chat_resume)
    _bus.register("agent.chat.enqueue", _agent_chat_enqueue)
    _bus.register("agent.chat.queue.list", _agent_chat_queue_list)
    _bus.register("agent.chat.queue.remove", _agent_chat_queue_remove)

    def _agent_chat_timeout(p: dict) -> None:
        # 桥接层兜底超时：真正置位取消事件，避免界面已结束、后台仍在操作浏览器
        try:
            agent_chat_service.cancel(
                str(p.get("request_id", "")), str(p.get("id", "")))
        except Exception:  # noqa: BLE001 —— 超时收尾失败不影响错误返回
            pass

    _bus.set_timeout_hook("agent.chat", _agent_chat_timeout)
    _bus.set_timeout_hook("agent.chat.resume", _agent_chat_timeout)
    _bus.register("agent.session", _agent_session)
    _bus.register("agent.sessions.list", _agent_sessions_list)
    _bus.register("agent.session.reset", _agent_session_reset)
    _bus.register("agent.session.rename", _agent_session_rename)
    _bus.register("agent.session.autoname", _agent_session_autoname)

    async def _agent_chat_approve(p, _ws) -> dict:
        try:
            return await asyncio.to_thread(
                agent_chat_service.resolve_approval,
                str(p.get("pending_id", "")),
                bool(p.get("approved")),
                str(p.get("request_id", "")),
            )
        except agent_chat_service.AgentChatError as e:
            raise BridgeError(e.code, e.message) from None

    async def _agent_chat_cancel(p, _ws) -> dict:
        # 停止进行中的全局 Agent 对话：置位取消事件（run_agent 轮间/工具中轮询退出）
        try:
            return await asyncio.to_thread(
                agent_chat_service.cancel,
                str(p.get("request_id", "")),
                str(p.get("id", "")),
            )
        except agent_chat_service.AgentChatError as e:
            raise BridgeError(e.code, e.message) from None

    async def _agent_ask_user_resolve(p, _ws) -> dict:
        # 提交反问答案：唤醒正在阻塞等待的 ask_user 工具调用
        try:
            return await asyncio.to_thread(
                agent_chat_service.resolve_user_input,
                str(p.get("pending_id", "")),
                str(p.get("answer", "")),
                str(p.get("chosen_option", "")),
            )
        except agent_chat_service.AgentChatError as e:
            raise BridgeError(e.code, e.message) from None

    async def _agent_interrupt_resolve(p, _ws) -> dict:
        # 确认任意步骤暂停：唤醒正在阻塞等待的 interrupt 工具调用
        try:
            return await asyncio.to_thread(
                agent_chat_service.resolve_interrupt,
                str(p.get("pending_id", "")),
                str(p.get("answer", "")),
                str(p.get("chosen_option", "")),
            )
        except agent_chat_service.AgentChatError as e:
            raise BridgeError(e.code, e.message) from None

    _bus.register("agent.chat.approve", _agent_chat_approve)
    _bus.register("agent.chat.cancel", _agent_chat_cancel)
    _bus.register("agent.ask_user.resolve", _agent_ask_user_resolve)
    _bus.register("agent.chat.interrupt.resolve", _agent_interrupt_resolve)

    async def _agent_running_list(_p, _ws) -> dict:
        # 只读：进行中 Agent 对话快照（前端重载后重建 Agent 黄点），
        # 读锁即返回，已加入 server.UNTETHERED_COMMANDS 免全局写锁排队
        running = await asyncio.to_thread(agent_chat_service.list_running)
        return {"running": running}

    _bus.register("agent.running.list", _agent_running_list)

    # ---- Agent 浏览器 Profile 绑定（单字段增量保存，走 agent_profile_service.save_agent）----
    async def _agent_save_browser_profile(p, _ws) -> dict:
        aid = str(p.get("agent_id", "")).strip()
        profile_id = str(p.get("browser_profile_id", "")).strip()
        if not aid:
            raise BridgeError("AGENT_BAD_ID", "缺少 agent_id")
        doc = await asyncio.to_thread(_agent_call, agent_profile_service.get_agent, aid)
        doc["browser_profile_id"] = profile_id  # 空 = shared
        saved = await asyncio.to_thread(
            _agent_call, agent_profile_service.save_agent, doc, doc.get("revision"))
        await _bus.broadcast("agent.changed", {"id": aid, "source": "user"})
        return {"ok": True, "agent": saved}

    _bus.register("agent.save_browser_profile", _agent_save_browser_profile)

    # ---- 工作流全局变量（config/global_variables.json）----
    def _globals_call(fn, *a, **kw):
        try:
            return fn(*a, **kw)
        except global_variable_service.GlobalVariableError as e:
            raise BridgeError(e.code, e.message)

    async def _workflow_globals_list(_p, _ws) -> dict:
        return {"variables": await asyncio.to_thread(
            _globals_call, global_variable_service.list_variables)}

    async def _workflow_globals_save(p, _ws) -> dict:
        # 兼容 {"variables": [...]} 与直接传数组两种 payload
        raw = p.get("variables") if isinstance(p, dict) else p
        items = await asyncio.to_thread(
            _globals_call, global_variable_service.save_variables, raw)
        await _bus.broadcast("workflow.globals.changed", {})
        return {"ok": True, "variables": items}

    _bus.register("workflow.globals.list", _workflow_globals_list)
    _bus.register("workflow.globals.save", _workflow_globals_save)

    # ---- 工作流定时执行（data/schedules.json；仅应用运行期间生效）----
    def _schedule_call(fn, *a, **kw):
        try:
            return fn(*a, **kw)
        except (schedule_service.ScheduleError, WorkflowError) as e:
            raise BridgeError(e.code, e.message)

    async def _schedule_get(p, _ws) -> dict:
        return {"schedule": await asyncio.to_thread(
            _schedule_call, schedule_service.get_schedule, str(p.get("id", "")))}

    async def _schedule_list(_p, _ws) -> dict:
        return {"schedules": await asyncio.to_thread(
            _schedule_call, schedule_service.list_schedules)}

    async def _schedule_save(p, _ws) -> dict:
        schedule = await asyncio.to_thread(
            _schedule_call, schedule_service.save_schedule,
            str(p.get("id", "")), bool(p.get("enabled", False)),
            str(p.get("cron", "")), p.get("inputs"))
        return {"ok": True, "schedule": schedule}

    async def _schedule_delete(p, _ws) -> dict:
        return await asyncio.to_thread(
            _schedule_call, schedule_service.delete_schedule, str(p.get("id", "")))

    async def _schedule_preview(p, _ws) -> dict:
        runs = await asyncio.to_thread(
            _schedule_call, schedule_service.preview,
            str(p.get("cron", "")), int(p.get("count", 5) or 5))
        return {"runs": runs}

    async def _schedule_run_now(p, _ws) -> dict:
        run_id = await asyncio.to_thread(
            _schedule_call, schedule_service.run_now, str(p.get("id", "")),
            _bus.emit, p.get("inputs") if isinstance(p.get("inputs"), dict) else None)
        return {"run_id": run_id}

    _bus.register("workflow.schedule.get", _schedule_get)
    _bus.register("workflow.schedule.list", _schedule_list)
    _bus.register("workflow.schedule.save", _schedule_save)
    _bus.register("workflow.schedule.delete", _schedule_delete)
    _bus.register("workflow.schedule.preview", _schedule_preview)
    _bus.register("workflow.schedule.run_now", _schedule_run_now)

    # ---- 本地插件库（data/plugins；首期只支持本地导入）----
    def _plugin_call(fn, *a, **kw):
        try:
            return fn(*a, **kw)
        except plugin_service.PluginError as e:
            raise BridgeError(e.code, e.message)

    async def _plugin_list(_p, _ws) -> dict:
        return {"plugins": await asyncio.to_thread(
            _plugin_call, plugin_service.list_plugins)}

    async def _plugin_get(p, _ws) -> dict:
        return {"plugin": await asyncio.to_thread(
            _plugin_call, plugin_service.get_plugin, str(p.get("id", "")))}

    async def _plugin_import(p, _ws) -> dict:
        result = await asyncio.to_thread(
            _plugin_call, plugin_service.import_plugin, str(p.get("path", "")))
        await _bus.broadcast("plugin.changed", {})
        return result

    async def _plugin_delete(p, _ws) -> dict:
        result = await asyncio.to_thread(
            _plugin_call, plugin_service.delete_plugin, str(p.get("id", "")))
        await _bus.broadcast("plugin.changed", {})
        return result

    async def _plugin_defaults_save(p, _ws) -> dict:
        result = await asyncio.to_thread(
            _plugin_call, plugin_service.save_defaults,
            str(p.get("id", "")), p.get("defaults") or {})
        await _bus.broadcast("plugin.changed", {})
        return {"defaults": result}

    _bus.register("plugin.list", _plugin_list)
    _bus.register("plugin.get", _plugin_get)
    _bus.register("plugin.import", _plugin_import)
    _bus.register("plugin.delete", _plugin_delete)
    _bus.register("plugin.defaults.save", _plugin_defaults_save)

    # ---- Agent Skill 库（data/skills）----
    def _skill_call(fn, *a, **kw):
        try:
            return fn(*a, **kw)
        except skill_service.SkillError as e:
            raise BridgeError(e.code, e.message)

    async def _skill_list(_p, _ws) -> dict:
        return {"skills": await asyncio.to_thread(
            _skill_call, skill_service.list_skills)}

    async def _skill_get(p, _ws) -> dict:
        return {"skill": await asyncio.to_thread(
            _skill_call, skill_service.get_skill, str(p.get("id", "")))}

    async def _skill_import(p, _ws) -> dict:
        result = await asyncio.to_thread(
            _skill_call, skill_service.import_skill, str(p.get("path", "")))
        await _bus.broadcast("skill.changed", {})
        return result

    async def _skill_save(p, _ws) -> dict:
        draft = p.get("skill") if isinstance(p.get("skill"), dict) else p
        result = await asyncio.to_thread(
            _skill_call, skill_service.save_skill, draft)
        await _bus.broadcast("skill.changed", {})
        return {"ok": True, "skill": result}

    async def _skill_delete(p, _ws) -> dict:
        result = await asyncio.to_thread(
            _skill_call, skill_service.delete_skill, str(p.get("id", "")))
        await _bus.broadcast("skill.changed", {})
        return result

    _bus.register("skill.list", _skill_list)
    _bus.register("skill.get", _skill_get)
    _bus.register("skill.import", _skill_import)
    _bus.register("skill.save", _skill_save)
    _bus.register("skill.delete", _skill_delete)

    # ---- Skill 社区（SkillHub 代理：榜单 / 搜索 / 安装）----
    async def _skill_market_list(p, _ws) -> dict:
        return {"skills": await asyncio.to_thread(
            _skill_call, skill_market.list_market, str(p.get("tab", "hot")))}

    async def _skill_market_search(p, _ws) -> dict:
        try:
            limit = int(p.get("limit") or 30)
        except (TypeError, ValueError):
            limit = 30
        return {"skills": await asyncio.to_thread(
            _skill_call, skill_market.search_market, str(p.get("q", "")), limit)}

    async def _skill_market_install(p, _ws) -> dict:
        result = await asyncio.to_thread(
            _skill_call, skill_market.install_market,
            str(p.get("slug", "")), str(p.get("namespace", "")),
            str(p.get("version", "")), bool(p.get("force")),
            display_name=str(p.get("name", "")),
            summary=str(p.get("summary", "")),
            author=str(p.get("author", "")),
            homepage=str(p.get("homepage", "")),
            requires_api_key=bool(p.get("requires_api_key")))
        await _bus.broadcast("skill.changed", {})
        return result

    _bus.register("skill.market.list", _skill_market_list)
    _bus.register("skill.market.search", _skill_market_search)
    _bus.register("skill.market.install", _skill_market_install)

    # ---- 外部 MCP 服务（config/mcp_servers.json）----
    def _mcp_call(fn, *a, **kw):
        try:
            return fn(*a, **kw)
        except mcp_client.McpError as e:
            raise BridgeError(e.code, e.message)

    async def _mcp_list(_p, _ws) -> dict:
        return {"servers": await asyncio.to_thread(_mcp_call, mcp_client.list_servers)}

    async def _mcp_save(p, _ws) -> dict:
        server = await asyncio.to_thread(
            _mcp_call, mcp_client.save_server,
            p.get("server") if isinstance(p.get("server"), dict) else p)
        await _bus.broadcast("mcp.changed", {})
        return {"ok": True, "server": server}

    async def _mcp_delete(p, _ws) -> dict:
        result = await asyncio.to_thread(
            _mcp_call, mcp_client.delete_server, str(p.get("id", "")))
        await _bus.broadcast("mcp.changed", {})
        return result

    async def _mcp_tools(p, _ws) -> dict:
        timeout = p.get("timeout")
        try:
            timeout = float(timeout) if timeout not in (None, "") else None
        except (TypeError, ValueError):
            timeout = None
        return await asyncio.to_thread(
            _mcp_call, mcp_client.test_server, str(p.get("id", "")), timeout)

    async def _mcp_defaults_set(p, _ws) -> dict:
        server = await asyncio.to_thread(
            _mcp_call, mcp_client.set_tool_defaults,
            str(p.get("id", "")), str(p.get("tool", "")), p.get("values") or {})
        await _bus.broadcast("mcp.changed", {})
        return {"ok": True, "server": server}

    async def _mcp_test(p, _ws) -> dict:
        """按表单当前配置测试连接（不落盘，含未保存的请求头/密钥）。"""
        server = p.get("server")
        if not isinstance(server, dict):
            raise BridgeError("MCP_INVALID", "缺少待测试的服务配置")
        timeout = p.get("timeout")
        try:
            timeout = float(timeout) if timeout not in (None, "") else None
        except (TypeError, ValueError):
            timeout = None
        return await asyncio.to_thread(
            _mcp_call, mcp_client.test_config, server, timeout)

    _bus.register("mcp.list", _mcp_list)
    _bus.register("mcp.save", _mcp_save)
    _bus.register("mcp.defaults.set", _mcp_defaults_set)
    _bus.register("mcp.delete", _mcp_delete)
    _bus.register("mcp.tools", _mcp_tools)
    _bus.register("mcp.test", _mcp_test)

    # ---- MCP 社区市场（mcpmarket.cn 代理；市场故障不影响本地 MCP 功能）----
    def _mcp_market_call(fn, *a, **kw):
        try:
            return fn(*a, **kw)
        except (mcp_market.McpMarketError, mcp_client.McpError) as e:
            raise BridgeError(e.code, e.message)

    async def _mcp_market_categories(_p, _ws) -> dict:
        return {"categories": await asyncio.to_thread(
            _mcp_market_call, mcp_market.list_categories)}

    async def _mcp_market_list(p, _ws) -> dict:
        page = p.get("page")
        try:
            page = int(page) if page not in (None, "") else 1
        except (TypeError, ValueError):
            page = 1
        result = await asyncio.to_thread(
            _mcp_market_call, mcp_market.list_market, str(p.get("tab", "all")), page)
        return {"items": result["items"]}

    async def _mcp_market_search(p, _ws) -> dict:
        try:
            limit = int(p.get("limit") or 30)
        except (TypeError, ValueError):
            limit = 30
        return {"items": await asyncio.to_thread(
            _mcp_market_call, mcp_market.search_market, str(p.get("q", "")), limit)}

    async def _mcp_market_item(p, _ws) -> dict:
        return {"item": await asyncio.to_thread(
            _mcp_market_call, mcp_market.get_item, str(p.get("id", "")))}

    async def _mcp_market_add(p, _ws) -> dict:
        result = await asyncio.to_thread(
            _mcp_market_call, mcp_market.install_market,
            str(p.get("id", "")), bool(p.get("force")))
        await _bus.broadcast("mcp.changed", {})
        return result

    _bus.register("mcp.market.categories", _mcp_market_categories)
    _bus.register("mcp.market.list", _mcp_market_list)
    _bus.register("mcp.market.search", _mcp_market_search)
    _bus.register("mcp.market.item", _mcp_market_item)
    _bus.register("mcp.market.add", _mcp_market_add)

    # ---- 子 Agent 配置（config/subagents.json）----
    def _subagent_call(fn, *a, **kw):
        try:
            return fn(*a, **kw)
        except subagent_service.SubagentError as e:
            raise BridgeError(e.code, e.message)

    async def _subagent_list(_p, _ws) -> dict:
        return {"subagents": await asyncio.to_thread(
            _subagent_call, subagent_service.list_subagents)}

    async def _subagent_save(p, _ws) -> dict:
        item = await asyncio.to_thread(
            _subagent_call, subagent_service.save_subagent,
            p.get("subagent") if isinstance(p.get("subagent"), dict) else p)
        await _bus.broadcast("subagent.changed", {})
        return {"ok": True, "subagent": item}

    async def _subagent_delete(p, _ws) -> dict:
        result = await asyncio.to_thread(
            _subagent_call, subagent_service.delete_subagent,
            str(p.get("id", "")))
        await _bus.broadcast("subagent.changed", {})
        return result

    _bus.register("subagent.list", _subagent_list)
    _bus.register("subagent.save", _subagent_save)
    _bus.register("subagent.delete", _subagent_delete)

    # ---- 知识库注册表（config/knowledge_bases.json）----
    def _knowledge_call(fn, *a, **kw):
        try:
            return fn(*a, **kw)
        except knowledge_service.KnowledgeError as e:
            raise BridgeError(e.code, e.message)

    async def _knowledge_list(_p, _ws) -> dict:
        return {"bases": await asyncio.to_thread(_knowledge_call, knowledge_service.list_bases)}

    async def _knowledge_save(p, _ws) -> dict:
        base = await asyncio.to_thread(
            _knowledge_call, knowledge_service.save_base,
            p.get("base") if isinstance(p.get("base"), dict) else p)
        await _bus.broadcast("knowledge.changed", {})
        return {"ok": True, "base": base}

    async def _knowledge_import_into(p, _ws) -> dict:
        """往已存在的本地知识库追加导入 文件/文件夹/zip（合并，同名覆盖）"""
        result = await asyncio.to_thread(
            _knowledge_call, knowledge_service.import_into,
            str(p.get("id", "")), str(p.get("source", "")))
        await _bus.broadcast("knowledge.changed", {})
        return result

    async def _knowledge_create(p, _ws) -> dict:
        """新建空知识库：在 data/knowledge 下建本地副本目录（支持创建即入组）"""
        result = await asyncio.to_thread(
            _knowledge_call, knowledge_service.create_base,
            str(p.get("name", "")), str(p.get("description", "")),
            str(p.get("folder_id", "")))
        await _bus.broadcast("knowledge.changed", {})
        return result

    async def _knowledge_delete(p, _ws) -> dict:
        result = await asyncio.to_thread(
            _knowledge_call, knowledge_service.delete_base,
            str(p.get("id", "")), bool(p.get("purge")))
        await _bus.broadcast("knowledge.changed", {})
        return result

    async def _knowledge_files(p, _ws) -> dict:
        """列知识库内文本文件（管理弹窗内容浏览）"""
        return await asyncio.to_thread(
            _knowledge_call, knowledge_service.list_base_files,
            str(p.get("id", "")))

    async def _knowledge_read_file(p, _ws) -> dict:
        """读知识库内单个文本文件全文（超 100K 字符截断）"""
        return await asyncio.to_thread(
            _knowledge_call, knowledge_service.read_base_file,
            str(p.get("id", "")), str(p.get("path", "")))

    async def _knowledge_save_file(p, _ws) -> dict:
        """把编辑后的文件内容写回知识库内已有文本文件（仅本地库，防越界）"""
        return await asyncio.to_thread(
            _knowledge_call, knowledge_service.save_base_file,
            str(p.get("id", "")), str(p.get("path", "")), str(p.get("content", "")))

    async def _knowledge_create_file(p, _ws) -> dict:
        """新建知识库内文本文件（仅本地库；子目录自动创建；复用 agent_write_file 的校验）"""
        return await asyncio.to_thread(
            _knowledge_call, knowledge_service.agent_write_file,
            str(p.get("id", "")), str(p.get("path", "")), str(p.get("content", "")))

    # ---- 知识库分组（config/knowledge_groups.json）----
    async def _knowledge_group_list(_p, _ws) -> dict:
        return {"groups": await asyncio.to_thread(
            _knowledge_call, knowledge_service.list_groups)}

    async def _knowledge_group_create(p, _ws) -> dict:
        group = await asyncio.to_thread(
            _knowledge_call, knowledge_service.create_group,
            str(p.get("name", "")), str(p.get("color", "")))
        await _bus.broadcast("knowledge.group.changed", {"source": "user"})
        return {"group": group}

    async def _knowledge_group_rename(p, _ws) -> dict:
        group = await asyncio.to_thread(
            _knowledge_call, knowledge_service.rename_group,
            str(p.get("id", "")), str(p.get("name", "")))
        await _bus.broadcast("knowledge.group.changed", {"id": group["id"], "source": "user"})
        return {"group": group}

    async def _knowledge_group_color(p, _ws) -> dict:
        group = await asyncio.to_thread(
            _knowledge_call, knowledge_service.set_group_color,
            str(p.get("id", "")), str(p.get("color", "")))
        await _bus.broadcast("knowledge.group.changed", {"id": group["id"], "source": "user"})
        return {"group": group}

    async def _knowledge_group_reorder(p, _ws) -> dict:
        groups = await asyncio.to_thread(
            _knowledge_call, knowledge_service.reorder_groups, p.get("order") or [])
        await _bus.broadcast("knowledge.group.changed", {"source": "user"})
        return {"groups": groups}

    async def _knowledge_group_delete(p, _ws) -> dict:
        result = await asyncio.to_thread(
            _knowledge_call, knowledge_service.delete_group, str(p.get("id", "")))
        await _bus.broadcast("knowledge.group.changed", {"id": str(p.get("id", "")), "source": "user"})
        if result.get("cleared"):
            await _bus.broadcast("knowledge.changed", {"source": "user"})
        return result

    async def _knowledge_move(p, _ws) -> dict:
        """移动知识库到分组（folder_id 为空表示移出分组）"""
        base = await asyncio.to_thread(
            _knowledge_call, knowledge_service.move_base,
            str(p.get("id", "")), str(p.get("folder_id", "")))
        await _bus.broadcast("knowledge.changed", {"source": "user"})
        return {"ok": True, "base": base}

    _bus.register("knowledge.list", _knowledge_list)
    _bus.register("knowledge.save", _knowledge_save)
    _bus.register("knowledge.create", _knowledge_create)
    _bus.register("knowledge.import_into", _knowledge_import_into)
    _bus.register("knowledge.delete", _knowledge_delete)
    _bus.register("knowledge.files", _knowledge_files)
    _bus.register("knowledge.read_file", _knowledge_read_file)
    _bus.register("knowledge.save_file", _knowledge_save_file)
    _bus.register("knowledge.create_file", _knowledge_create_file)
    _bus.register("knowledge.group.list", _knowledge_group_list)
    _bus.register("knowledge.group.create", _knowledge_group_create)
    _bus.register("knowledge.group.rename", _knowledge_group_rename)
    _bus.register("knowledge.group.color", _knowledge_group_color)
    _bus.register("knowledge.group.reorder", _knowledge_group_reorder)
    _bus.register("knowledge.group.delete", _knowledge_group_delete)
    _bus.register("knowledge.move", _knowledge_move)

    # ---- Agent 记忆（全局共享 + 单 Agent 专属）----
    def _memory_call(fn, *a, **kw):
        try:
            return fn(*a, **kw)
        except memory_service.MemoryError as e:
            raise BridgeError(e.code, e.message)

    async def _memory_get(p, _ws) -> dict:
        return await asyncio.to_thread(
            _memory_call, memory_service.get_texts, str(p.get("agent_id", "")))

    async def _memory_save(p, _ws) -> dict:
        result = await asyncio.to_thread(
            _memory_call, memory_service.save_text,
            str(p.get("scope", "agent")), str(p.get("agent_id", "")),
            str(p.get("text", "")))
        await _bus.broadcast("memory.changed", {})
        return {"ok": True, "entry": result}

    _bus.register("memory.get", _memory_get)
    _bus.register("memory.save", _memory_save)

    # ---- AI 模型配置（config/llm.json，独立于 config.json / settings.json）----
    async def _llm_get(_p, _ws):
        return {"config": await asyncio.to_thread(_llm_service.get_config)}

    async def _llm_save(p, _ws):
        try:
            cfg = await asyncio.to_thread(_llm_service.save_config, p.get("config"))
        except _llm_service.LLMError as e:
            raise BridgeError(e.code, e.message)
        return {"ok": True, "config": cfg}

    async def _llm_test(p, _ws):
        try:
            return await asyncio.to_thread(_llm_service.test_connection, p.get("config"))
        except _llm_service.LLMError as e:
            raise BridgeError(e.code, e.message)

    _bus.register("llm.get", _llm_get)
    _bus.register("llm.save", _llm_save)
    _bus.register("llm.test", _llm_test)

    # ---- 多模型管理（config/llm.json models 列表）----
    async def _llm_list(_p, _ws):
        return await asyncio.to_thread(_llm_service.list_all)

    async def _llm_add(p, _ws):
        try:
            r = await asyncio.to_thread(_llm_service.add_model, p.get("model") or {})
            await _bus.broadcast("llm.changed", {})
            return r
        except _llm_service.LLMError as e:
            raise BridgeError(e.code, e.message)

    async def _llm_batch_add(p, _ws):
        try:
            r = await asyncio.to_thread(_llm_service.add_models_batch, p.get("models") or [])
            await _bus.broadcast("llm.changed", {})
            return r
        except _llm_service.LLMError as e:
            raise BridgeError(e.code, e.message)

    async def _llm_update(p, _ws):
        try:
            r = await asyncio.to_thread(
                _llm_service.update_model,
                str(p.get("model_id") or ""),
                p.get("patch") or {},
            )
            await _bus.broadcast("llm.changed", {})
            return r
        except _llm_service.LLMError as e:
            raise BridgeError(e.code, e.message)

    async def _llm_remove(p, _ws):
        try:
            r = await asyncio.to_thread(_llm_service.remove_model, str(p.get("model_id") or ""))
            await _bus.broadcast("llm.changed", {})
            return r
        except _llm_service.LLMError as e:
            raise BridgeError(e.code, e.message)

    async def _llm_activate(p, _ws):
        try:
            r = await asyncio.to_thread(_llm_service.set_active, str(p.get("model_id") or ""))
            await _bus.broadcast("llm.changed", {})
            return r
        except _llm_service.LLMError as e:
            raise BridgeError(e.code, e.message)

    async def _llm_remote_models(p, _ws):
        try:
            override = {
                "base_url": p.get("base_url"),
                "api_key": p.get("api_key"),
            }
            return await asyncio.to_thread(_llm_service.list_remote_models, override)
        except _llm_service.LLMError as e:
            raise BridgeError(e.code, e.message)

    async def _llm_vendor_add(p, _ws):
        try:
            r = await asyncio.to_thread(_llm_service.vendor_add, p.get("vendor") or {})
            await _bus.broadcast("llm.changed", {})
            return r
        except _llm_service.LLMError as e:
            raise BridgeError(e.code, e.message)

    async def _llm_vendor_update(p, _ws):
        try:
            r = await asyncio.to_thread(
                _llm_service.vendor_update,
                str(p.get("vendor_id") or ""),
                p.get("patch") or {},
            )
            await _bus.broadcast("llm.changed", {})
            return r
        except _llm_service.LLMError as e:
            raise BridgeError(e.code, e.message)

    async def _llm_vendor_remove(p, _ws):
        try:
            r = await asyncio.to_thread(_llm_service.vendor_remove, str(p.get("vendor_id") or ""))
            await _bus.broadcast("llm.changed", {})
            return r
        except _llm_service.LLMError as e:
            raise BridgeError(e.code, e.message)

    _bus.register("llm.remote_models", _llm_remote_models)
    _bus.register("llm.list", _llm_list)
    _bus.register("llm.add", _llm_add)
    _bus.register("llm.batch_add", _llm_batch_add)
    _bus.register("llm.update", _llm_update)
    _bus.register("llm.remove", _llm_remove)
    _bus.register("llm.activate", _llm_activate)
    _bus.register("llm.vendor_add", _llm_vendor_add)
    _bus.register("llm.vendor_update", _llm_vendor_update)
    _bus.register("llm.vendor_remove", _llm_vendor_remove)

    # ---- 提示词优化（使用全局 AI 模型配置）----
    async def _prompt_optimize(p, _ws):
        try:
            return await asyncio.to_thread(
                _prompt_service.optimize,
                str(p.get("kind") or ""),
                str(p.get("text") or ""),
                p.get("context"),
            )
        except _prompt_service.PromptError as e:
            raise BridgeError(e.code, e.message)

    _bus.register("prompt.optimize", _prompt_optimize)

    # ---- 浏览器控制 MCP 连接信息（/api/mcp 由 server.py 提供）----
    async def _mcp_info(_p, _ws):
        info = _mcp_service.server_info()
        return {
            **info,
            "endpoint": f"http://127.0.0.1:{_ACTIVE_PORT}/api/mcp",
            "token": _token_mod.get_token(),
        }

    _bus.register("mcp.info", _mcp_info)

    # ---- 原生文件/文件夹选择对话框（Web 端「浏览路径」按钮）----
    # 模态对话框阻塞线程 → to_thread 跑，不卡事件循环；取消返回 {"path": ""}
    async def _dialog_pick_file(p, _ws):
        try:
            path = await asyncio.to_thread(
                pick_file, str(p.get("title") or "选择工具路径"),
                str(p.get("initial_dir") or ""))
        except DialogError as e:
            raise BridgeError(e.code, e.message)
        return {"path": path}

    async def _dialog_pick_folder(p, _ws):
        try:
            path = await asyncio.to_thread(
                pick_folder, str(p.get("title") or "选择工具文件夹"),
                str(p.get("initial_dir") or ""))
        except DialogError as e:
            raise BridgeError(e.code, e.message)
        return {"path": path}

    _bus.register("dialog.pick_file", _dialog_pick_file)
    _bus.register("dialog.pick_folder", _dialog_pick_folder)

    # ---- 更新记录 handler（update.record）：纯 dict，直接返回（数据源 bridge/update_service.py）----
    async def _update_record(p, _ws):
        return {"versions": get_update_record_content()}

    _bus.register("update.record", _update_record)

    # ---- 更新设置（config/update.json 仓库配置 + GitHub latest Release 检查）----
    async def _update_repo_get(p, _ws):
        return {"repo": get_repo(), "source": get_source(), "local_version": APP_VERSION}

    async def _update_repo_save(p, _ws):
        try:
            repo = save_repo(p.get("repo") or "")
        except UpdateError as e:
            raise BridgeError(e.code, e.message)
        return {"ok": True, "repo": repo}

    async def _update_source_save(p, _ws):
        try:
            src = save_source(str(p.get("source") or ""))
        except UpdateError as e:
            raise BridgeError(e.code, e.message)
        return {"ok": True, "source": src}

    async def _update_check(p, _ws):
        try:
            # 仓库/更新源回退链在 service 内（入参 → 已存配置 → 内置默认）
            return await asyncio.to_thread(check_update, (p.get("repo") or ""),
                                           str(p.get("source") or ""))
        except UpdateError as e:
            raise BridgeError(e.code, e.message)

    # ---- v2.2.4：程序内一键下载安装（GitHub Release win-setup.exe → updates/ → 静默安装）----
    # 下载走后台线程 + SSE 进度：update.download 立即返回 started，
    # 前端不阻塞在 fetch 上（16MB 包在慢网络 >> 默认 15s 超时），靠 update.progress 事件驱动 UI。
    async def _update_download(p, _ws):
        asset = p.get("asset")
        if not isinstance(asset, dict):
            raise BridgeError("UPDATE_ASSET_INVALID", "缺少安装包资产信息，请先检查更新")

        def prog(got: int, total: int) -> None:
            asyncio.run_coroutine_threadsafe(
                _bus.broadcast("update.progress", {
                    "phase": "downloading",
                    "downloaded": got, "total": total,
                    "percent": int(got * 100 / total) if total else 0,
                }), _bus._loop)

        def task() -> None:
            try:
                path = download_installer(asset, prog)
                asyncio.run_coroutine_threadsafe(
                    _bus.broadcast("update.progress", {"phase": "downloaded", "path": path, "percent": 100}),
                    _bus._loop)
            except UpdateError as e:
                asyncio.run_coroutine_threadsafe(
                    _bus.broadcast("update.progress", {"phase": "error", "message": e.message}),
                    _bus._loop)

        threading.Thread(target=task, name="update-download", daemon=True).start()
        return {"ok": True, "started": True}

    async def _update_pick_asset(p, _ws):
        try:
            r = await asyncio.to_thread(check_update, (p.get("repo") or ""),
                                        str(p.get("source") or ""))
            return {"ok": True, "asset": pick_installer_asset(r.get("assets") or []),
                    "latest_version": r.get("latest_version")}
        except UpdateError as e:
            raise BridgeError(e.code, e.message)

    async def _update_install(p, _ws):
        try:
            path = str(p.get("path") or "")
            await asyncio.to_thread(start_install, path)
            # 启动安装程序后延迟退出自身（让 HTTP 响应先发出去，避免旧 exe 占用安装目录）
            threading.Timer(1.0, lambda: os._exit(0)).start()
            return {"ok": True, "message": "安装程序已启动，应用即将退出以完成更新"}
        except UpdateError as e:
            raise BridgeError(e.code, e.message)

    _bus.register("update.repo.get", _update_repo_get)
    _bus.register("update.repo.save", _update_repo_save)
    _bus.register("update.source.save", _update_source_save)
    _bus.register("update.check", _update_check)
    _bus.register("update.pick_asset", _update_pick_asset)
    _bus.register("update.download", _update_download)
    _bus.register("update.install", _update_install)

    # ---- 快捷键设置（config/shortcuts.json 槽位表；整表覆盖保存 + 广播即时生效）----
    async def _shortcut_get(p, _ws):
        try:
            return get_shortcuts()
        except ShortcutError as e:
            raise BridgeError(e.code, e.message)

    async def _shortcut_set(p, _ws):
        try:
            r = set_shortcuts(p.get("shortcuts"))
        except ShortcutError as e:
            raise BridgeError(e.code, e.message)
        await _bus.broadcast("shortcut.changed", {"shortcuts": r["shortcuts"]})
        return r

    _bus.register("shortcut.get", _shortcut_get)
    _bus.register("shortcut.set", _shortcut_set)

    # ---- 系统级全局热键（v2.3.6）：带 Ctrl/Alt/Shift 的组合交给 Win32 RegisterHotKey，
    #      应用未聚焦 / 最小化到托盘时也能触发；单键仍由前端应用内监听处理 ----
    async def _shortcut_global_apply(p, _ws):
        items = p.get("items")
        if not isinstance(items, list):
            return {"ok": False, "error": "items 必须是数组"}
        w = _active_window()
        if w is None:
            return {"ok": False, "error": "窗口尚未就绪"}
        try:
            import ctypes as _ct
            from ctypes import wintypes as _wt
            with _PENDING_HOTKEYS_LOCK:
                _PENDING_HOTKEYS.append(items)  # 批次队列：UI 线程每次取最新一批
            # 注册必须在接收 WM_HOTKEY 的 UI 线程执行 → 投递窗口消息
            _ct.windll.user32.PostMessageW(_wt.HWND(_handle_int(w)), _HOTKEY_APPLY_MSG, 0, 0)
        except Exception as e:
            return {"ok": False, "error": str(e)}
        return {"ok": True}

    _bus.register("shortcut.global_apply", _shortcut_global_apply)

    # ---- 通用设置（v2.0.15 config/settings.json：close_to_tray 等前后端共享偏好）----
    from . import settings_service as _settings_mod

    async def _settings_get(_p, _ws):
        return await asyncio.to_thread(_settings_mod.get_all)

    async def _settings_set(p, _ws):
        try:
            r = await asyncio.to_thread(_settings_mod.set, p)
        except _settings_mod.SettingsError as e:
            raise BridgeError(e.code, e.message)
        # 「允许调试内置浏览器网页」切换后，把 AreDevToolsEnabled 同步到已打开的浏览器标签
        if "browser_devtools" in (p or {}):
            try:
                from . import native_browser as _nb_mod

                await asyncio.to_thread(_nb_mod.apply_settings)
            except Exception:
                pass
        # 「窗口铺满屏幕」切换后即时生效：同步 Win11 窗口圆角（开→直角 / 关→系统圆角），
        # 并重设窗口几何（开→工作区铺满不盖任务栏 / 关→工作区 80% 居中）。
        if "window_fullscreen" in (p or {}):
            def _apply_window_mode():
                w = _active_window()
                if w is None:
                    return
                try:
                    _apply_dwm_corner_preference(_handle_int(w), rounded=not bool(r.get("window_fullscreen")))
                except Exception:
                    pass
                if sys.platform != "win32":
                    return
                try:
                    work = _window_work_area(w)
                    if not work:
                        return
                    if r.get("window_fullscreen"):
                        # 铺满 = 整块工作区（不盖任务栏）
                        _set_window_geometry_phys(w, work[0], work[1], work[2], work[3])
                    else:
                        x, y, ww, hh = _restore_geometry_for_work(work)
                        _set_window_geometry_phys(w, x, y, ww, hh)
                except Exception:
                    pass
            await asyncio.to_thread(_apply_window_mode)
        await _bus.broadcast("settings.changed", r)  # 多客户端同步（第二 webview/浏览器端同显）
        return {"ok": True, **r}

    _bus.register("settings.get", _settings_get)
    _bus.register("settings.set", _settings_set)

    # ---- 请求代理测试（保存前验证：经表单当前代理对 target 发一次 http_request，显示出口 IP）----
    async def _proxy_test(p, _ws):
        r = await asyncio.to_thread(
            agent_service.test_proxy_request,
            (p or {}).get("proxy") or {},
            str((p or {}).get("target") or ""),
            float((p or {}).get("timeout") or 15.0))
        return r

    _bus.register("proxy.test", _proxy_test)

    # ---- Gitee 备份管理 ----
    async def _backup_get(_p, _ws):
        return await asyncio.to_thread(backup_service.load_config)

    async def _backup_set(p, _ws):
        cfg = await asyncio.to_thread(backup_service.save_config, p or {})
        await _bus.broadcast("backup.changed", cfg)
        return {"ok": True, "config": cfg}

    async def _backup_test(p, _ws):
        r = await asyncio.to_thread(
            backup_service.test_connection,
            str((p or {}).get("url") or ""),
            str((p or {}).get("token") or ""))
        return r

    async def _backup_run_now(_p, _ws):
        return await asyncio.to_thread(backup_service.run_backup, _bus)

    async def _backup_list(_p, _ws):
        return await asyncio.to_thread(backup_service.list_backup_files, _bus)

    async def _backup_restore(p, _ws):
        paths = (p or {}).get("paths") or []
        return await asyncio.to_thread(backup_service.restore_files, paths, _bus)

    _bus.register("backup.get", _backup_get)
    _bus.register("backup.set", _backup_set)
    _bus.register("backup.test", _backup_test)
    _bus.register("backup.run_now", _backup_run_now)
    _bus.register("backup.list", _backup_list)
    _bus.register("backup.restore", _backup_restore)

    # ---- 网络共享（v3.1.28：允许局域网设备经浏览器访问同一套前端与后端）----
    async def _network_info(_p, _ws):
        from . import settings_service as _ss
        share = bool(_ss.get_all().get("network_share"))
        code = _token_mod.get_lan_code()
        return {
            "share_enabled": share,
            "host": "0.0.0.0" if share else "127.0.0.1",
            "port": _ACTIVE_PORT,
            "ips": await asyncio.to_thread(_lan_ips),
            # 局域网访问口令：仅 share 开启时有意义；前端设置页展示口令 / 复制带口令地址
            "lan_code": code if share else "",
            "lan_code_set": bool(code),
        }

    async def _network_share_set(p, _ws):
        """开关局域网共享：写 settings.network_share 并重启 HTTP 服务到对应监听地址。"""
        from . import settings_service as _ss
        want = bool((p or {}).get("enable"))
        r = await asyncio.to_thread(_ss.set, {"network_share": want})
        # 开启共享即对局域网开放：无口令时立即生成一个，避免「开了就能裸用」
        if want and not _token_mod.get_lan_code():
            await asyncio.to_thread(_token_mod.set_lan_code, "")
        host = "0.0.0.0" if want else "127.0.0.1"
        ok = await asyncio.to_thread(_restart_http_server, host)
        if not ok:
            # 回退：把开关写回旧值，避免 UI 状态与实际监听不一致
            await asyncio.to_thread(_ss.set, {"network_share": (not want)})
            await _bus.broadcast("settings.changed", _ss.get_all())
            raise BridgeError("NETWORK_SHARE_FAILED", "切换监听地址失败，已回退原设置")
        await _bus.broadcast("settings.changed", r)  # 多客户端同步
        return {"ok": True, "share_enabled": want, "host": host, "port": _ACTIVE_PORT,
                "ips": await asyncio.to_thread(_lan_ips),
                "lan_code": _token_mod.get_lan_code() if want else ""}

    async def _network_lan_code_regenerate(_p, _ws):
        """重新生成局域网访问口令（旧口令立即失效，已登录的局域网客户端需重新登录）。"""
        code = await asyncio.to_thread(_token_mod.regenerate_lan_code)
        return {"ok": True, "lan_code": code}

    _bus.register("network.info", _network_info)
    _bus.register("network.share.set", _network_share_set)
    _bus.register("network.lan_code.regenerate", _network_lan_code_regenerate)

    # ---- 应用形态 / 自定义窗口控件（v2.0.8 无边框窗口：web 顶栏驱动 移动/最大化/拉伸/关闭）----
    async def _app_env(_p, _ws):
        return get_app_env()

    async def _app_quit(_p, _ws):
        # v2.0.15：「关闭后进入最小化」开启时 quit_app 最小化驻留托盘并返回 ack（不终止进程）；
        # 否则进程终止（本 handler 不返回）
        return await asyncio.to_thread(quit_app)

    async def _window_get_rect(_p, _ws):
        # v2.2.3：附带最大化状态 —— 顶栏拖拽据此判定「先还原再移动」，且页面重载后依然准确
        def _read():
            r = window_rect()
            return {"rect": r, "maximized": bool(r is not None and _is_window_maximized())}
        return await asyncio.to_thread(_read)

    async def _window_move(p, _ws):
        return await asyncio.to_thread(move_window, int(p.get("x", 0)), int(p.get("y", 0)))

    async def _window_resize(p, _ws):
        return await asyncio.to_thread(resize_window, int(p.get("width", 0)), int(p.get("height", 0)))

    async def _window_maximize(_p, _ws):
        return await asyncio.to_thread(toggle_maximize)

    async def _window_minimize(_p, _ws):
        return await asyncio.to_thread(minimize_window)

    async def _window_set_rect(p, _ws):
        return await asyncio.to_thread(set_window_rect, p.get("x", 0), p.get("y", 0), p.get("width", 960), p.get("height", 600))

    async def _window_set_background(p, _ws):
        return await asyncio.to_thread(set_window_background, int(p.get("r", 0)), int(p.get("g", 0)), int(p.get("b", 0)))

    async def _window_drag_begin(_p, _ws):
        return await asyncio.to_thread(drag_begin)

    async def _window_drag_end(_p, _ws):
        return await asyncio.to_thread(drag_end)

    async def _window_navigate(p, _ws):
        """跨窗口跳转（子窗口「主窗口打开」入口）：主窗提前 + 广播 SSE 事件由主窗前端导航。

        导航本身不在后端做（主窗路由是前端状态）；后端只负责把 OS 窗口提到前台
        （从最小化/驻留托盘也能找回）并转发目标路由。"""
        path = str(p.get("path") or "/")
        if not path.startswith("/"):
            raise BridgeError("ROUTE_INVALID", "仅支持应用内路由（/ 开头）")
        form = _active_window()
        if form is not None:
            try:
                import ctypes
                user32 = ctypes.windll.user32
                hwnd = _handle_int(form)
                user32.ShowWindow(hwnd, 9)  # SW_RESTORE：最小化态先还原
                user32.SetForegroundWindow(hwnd)
            except Exception as e:
                print(f"[bridge] 主窗口提前失败（忽略，事件仍会广播）：{e}")
        _bus.emit("window.navigate", {"path": path})
        return {"ok": True, "path": path}

    _bus.register("app.env", _app_env)
    _bus.register("app.quit", _app_quit)
    _bus.register("window.get_rect", _window_get_rect)
    _bus.register("window.move", _window_move)
    _bus.register("window.resize", _window_resize)
    _bus.register("window.maximize", _window_maximize)
    _bus.register("window.minimize", _window_minimize)
    _bus.register("window.set_rect", _window_set_rect)
    _bus.register("window.set_background", _window_set_background)
    _bus.register("window.drag_begin", _window_drag_begin)
    _bus.register("window.drag_end", _window_drag_end)
    _bus.register("window.navigate", _window_navigate)

    # ---- 浏览器 Profile 管理（config/browser_profiles.json）----
    def _profile_call(fn, *a, **kw):
        try:
            return fn(*a, **kw)
        except browser_profile_service.BrowserProfileError as e:
            raise BridgeError(e.code, e.message) from None

    async def _browser_profile_list(_p, _ws) -> dict:
        profiles = await asyncio.to_thread(_profile_call, browser_profile_service.list_profiles)
        return {"profiles": profiles}

    async def _browser_profile_create(p, _ws) -> dict:
        name = str(p.get("name", "")).strip()
        user_agent = str(p.get("user_agent", "")).strip()
        if not name:
            raise BridgeError("PROFILE_INVALID", "profile 名称不能为空")
        entry = await asyncio.to_thread(
            _profile_call, browser_profile_service.create_profile, name, user_agent)
        await _bus.broadcast("browser.profile.changed", {"profiles":
            await asyncio.to_thread(_profile_call, browser_profile_service.list_profiles)})
        return {"profile": entry}

    async def _browser_profile_rename(p, _ws) -> dict:
        pid = str(p.get("id", "")).strip()
        name = str(p.get("name", "")).strip()
        entry = await asyncio.to_thread(
            _profile_call, browser_profile_service.rename_profile, pid, name)
        await _bus.broadcast("browser.profile.changed", {"profiles":
            await asyncio.to_thread(_profile_call, browser_profile_service.list_profiles)})
        return {"profile": entry}

    async def _browser_profile_delete(p, _ws) -> dict:
        pid = str(p.get("id", "")).strip()
        result = await asyncio.to_thread(
            _profile_call, browser_profile_service.delete_profile, pid)
        if result.get("ok"):
            await _bus.broadcast("browser.profile.changed", {"profiles":
                await asyncio.to_thread(_profile_call, browser_profile_service.list_profiles)})
        return result

    async def _browser_profile_touch(p, _ws) -> dict:
        pid = str(p.get("id", "")).strip()
        await asyncio.to_thread(_profile_call, browser_profile_service.touch_profile, pid)
        return {"ok": True}

    _bus.register("browser.profile.list", _browser_profile_list)
    _bus.register("browser.profile.create", _browser_profile_create)
    _bus.register("browser.profile.rename", _browser_profile_rename)
    _bus.register("browser.profile.delete", _browser_profile_delete)
    _bus.register("browser.profile.touch", _browser_profile_touch)

    # ---- 内置浏览器扩展管理（config/browser_extensions.json；WebView2 LoadExtensionPath）----
    def _ext_call(fn, *a, **kw):
        try:
            return fn(*a, **kw)
        except browser_extension_service.BrowserExtensionError as e:
            raise BridgeError(e.code, e.message) from None

    async def _browser_ext_list(_p, _ws) -> dict:
        exts = await asyncio.to_thread(_ext_call, browser_extension_service.list_extensions)
        # 各 profile 的扩展白名单（null = 默认全启用项；list = 白名单）
        profiles = []
        for pf in await asyncio.to_thread(_profile_call, browser_profile_service.list_profiles):
            row = dict(pf)
            row["extensions"] = pf.get("extensions")
            profiles.append(row)
        return {"extensions": exts, "profiles": profiles}

    async def _browser_ext_add(p, _ws) -> dict:
        path = str(p.get("path", "")).strip()
        if not path:
            raise BridgeError("EXTENSION_INVALID", "缺少扩展路径")
        is_crx = path.lower().endswith(".crx")
        entry = await asyncio.to_thread(
            _ext_call, browser_extension_service.add_from_crx if is_crx
            else browser_extension_service.add_unpacked, path)
        await _bus.broadcast("browser.extension.changed", {"event": "added", "id": entry.get("id")})
        return entry

    async def _browser_ext_remove(p, _ws) -> dict:
        r = await asyncio.to_thread(
            _ext_call, browser_extension_service.remove, str(p.get("id", "")))
        await _bus.broadcast("browser.extension.changed", {"event": "removed", "id": r.get("id")})
        return {"ok": True, "id": r.get("id")}

    async def _browser_ext_toggle(p, _ws) -> dict:
        r = await asyncio.to_thread(
            _ext_call, browser_extension_service.set_enabled,
            str(p.get("id", "")), bool(p.get("enabled", True)))
        await _bus.broadcast("browser.extension.changed",
                             {"event": "toggled", "id": r.get("id"), "enabled": r.get("enabled")})
        return {"ok": True, **r}

    async def _browser_ext_assign(p, _ws) -> dict:
        pid = str(p.get("profile_id", "")).strip()
        if not pid:
            raise BridgeError("PROFILE_BAD_ID", "缺少 profile_id")
        raw = p.get("ids")
        ids = None if raw is None else [str(x) for x in raw]
        r = await asyncio.to_thread(_ext_call, browser_extension_service.assign_profile, pid, ids)
        await _bus.broadcast("browser.extension.changed", {"event": "assigned", "profile_id": pid})
        return {"ok": True, **r}

    async def _browser_ext_reload(_p, _ws) -> dict:
        # 扩展加载绑定在 WebView2 环境创建时（不可热更）→ 关闭全部原生宿主，
        # 前端随后重新 attach 即按新扩展配置重建
        from . import native_browser as _nb_ext
        await asyncio.to_thread(_nb_ext.close_all)
        return {"ok": True}

    _bus.register("browser.extension.list", _browser_ext_list)
    _bus.register("browser.extension.add", _browser_ext_add)
    _bus.register("browser.extension.remove", _browser_ext_remove)
    _bus.register("browser.extension.toggle", _browser_ext_toggle)
    _bus.register("browser.extension.assign", _browser_ext_assign)
    _bus.register("browser.extension.reload", _browser_ext_reload)

    # ---- 原生内嵌浏览器（v2.3.0，仅 Windows 窗口模式）----
    # 目标网页作为原生 WebView2 的顶层文档加载，绕过 X-Frame-Options / CSP 的内嵌限制。
    # 不可用时抛 BridgeError，前端 BrowserPage 自动回退 iframe。
    def _nb():
        from . import native_browser

        return native_browser

    async def _browser_attach(p, _ws):
        nb = _nb()
        try:
            zoom = p.get("zoom")
            return await asyncio.to_thread(
                nb.attach,
                str(p.get("tab_id", "")),
                str(p.get("url", "")),
                p.get("rect") or {},
                bool(p.get("show", True)),
                None if zoom is None else float(zoom),
            )
        except nb.NativeBrowserError as e:
            raise BridgeError(e.code, e.message)

    async def _browser_set_rect_for(p, _ws):
        nb = _nb()
        try:
            zoom = p.get("zoom")
            return await asyncio.to_thread(
                nb.set_rect_for,
                str(p.get("tab_id", "")),
                p.get("rect") or {},
                None if zoom is None else float(zoom),
            )
        except nb.NativeBrowserError as e:
            raise BridgeError(e.code, e.message)

    async def _browser_set_rect(p, _ws):
        nb = _nb()
        try:
            return await asyncio.to_thread(nb.set_rect, p.get("rect") or {})
        except nb.NativeBrowserError as e:
            raise BridgeError(e.code, e.message)

    async def _browser_activate(p, _ws):
        nb = _nb()
        try:
            return await asyncio.to_thread(nb.activate, str(p.get("tab_id", "")))
        except nb.NativeBrowserError as e:
            raise BridgeError(e.code, e.message)

    async def _browser_hide(_p, _ws):
        nb = _nb()
        try:
            return await asyncio.to_thread(nb.hide)
        except nb.NativeBrowserError as e:
            raise BridgeError(e.code, e.message)

    async def _browser_hide_for(p, _ws):
        nb = _nb()
        try:
            return await asyncio.to_thread(nb.hide_session, str(p.get("tab_id", "")))
        except nb.NativeBrowserError as e:
            raise BridgeError(e.code, e.message)

    async def _browser_reload(p, _ws):
        nb = _nb()
        try:
            return await asyncio.to_thread(nb.reload, str(p.get("tab_id", "")))
        except nb.NativeBrowserError as e:
            raise BridgeError(e.code, e.message)

    async def _browser_navigate(p, _ws):
        nb = _nb()
        try:
            return await asyncio.to_thread(
                nb.navigate, str(p.get("tab_id", "")), str(p.get("url", ""))
            )
        except nb.NativeBrowserError as e:
            raise BridgeError(e.code, e.message)

    async def _browser_close(p, _ws):
        nb = _nb()
        try:
            return await asyncio.to_thread(nb.close, str(p.get("tab_id", "")))
        except nb.NativeBrowserError as e:
            raise BridgeError(e.code, e.message)

    async def _browser_back(p, _ws):
        nb = _nb()
        try:
            return await asyncio.to_thread(nb.back, str(p.get("tab_id", "")))
        except nb.NativeBrowserError as e:
            raise BridgeError(e.code, e.message)

    async def _browser_forward(p, _ws):
        nb = _nb()
        try:
            return await asyncio.to_thread(nb.forward, str(p.get("tab_id", "")))
        except nb.NativeBrowserError as e:
            raise BridgeError(e.code, e.message)

    async def _browser_state(p, _ws):
        nb = _nb()
        try:
            return await asyncio.to_thread(nb.state, str(p.get("tab_id", "")))
        except nb.NativeBrowserError as e:
            raise BridgeError(e.code, e.message)

    async def _browser_tabs_list(p, _ws):
        """已知浏览器标签快照（tab_id + 最后 URL）：供浮窗（独立 JS 实例）挂载时
        一次性同步主窗口已开的标签；非原生/无宿主时返回空列表，前端不报错。"""
        try:
            nb = _nb()
            tabs = await asyncio.to_thread(nb.list_tabs)
            return {"tabs": tabs or []}
        except Exception:
            return {"tabs": []}

    _bus.register("browser.attach", _browser_attach)
    _bus.register("browser.set_rect", _browser_set_rect)
    _bus.register("browser.set_rect_for", _browser_set_rect_for)
    _bus.register("browser.activate", _browser_activate)
    _bus.register("browser.hide", _browser_hide)
    _bus.register("browser.hide_for", _browser_hide_for)

    # ---- 原生浏览器主题同步（WebView2 DefaultBackgroundColor + color-scheme）----
    async def _browser_set_theme(p, _ws):
        r = int(p.get("r", 0x1E))
        g = int(p.get("g", 0x1F))
        b = int(p.get("b", 0x24))
        scheme = str(p.get("scheme", "dark"))
        try:
            nb = _nb()
            result = await asyncio.to_thread(nb.set_theme_color, r, g, b, scheme)
            return result
        except Exception:
            return {"ok": False}

    _bus.register("browser.set_theme", _browser_set_theme)

    # ---- 用系统默认浏览器打开任意 URL（地址栏「新标签页」标签的外部打开）----
    async def _shell_open_url(p, _ws):
        url = str(p.get("url", "")).strip()
        if not url or not re.match(r"^(https?|mailto):", url, re.I):
            raise BridgeError("URL_INVALID", "仅支持 http/https/mailto 链接")
        def _open() -> bool:
            import webbrowser
            return webbrowser.open(url)

        ok = await asyncio.to_thread(_open)
        return {"ok": bool(ok), "message": "已在外部浏览器打开" if ok else "未找到可用的外部浏览器"}
    _bus.register("shell.open_url", _shell_open_url)

    # ---- 在系统文件管理器中打开目录（Agent 工作区）----
    async def _shell_open_folder(p, _ws):
        from pathlib import Path
        from . import workflow_service

        raw = str(p.get("path", "")).strip()
        if not raw:
            raise BridgeError("PATH_INVALID", "目录不能为空")
        target = Path(raw).expanduser()
        if not target.is_absolute():
            target = workflow_service.project_root() / target
        try:
            if target.exists() and target.is_file():
                if os.name == "nt":
                    os.startfile(str(target))  # noqa: S606 —— 打开用户指定文件
                else:
                    subprocess.Popen(["xdg-open", str(target)])
            else:
                target.mkdir(parents=True, exist_ok=True)
                if os.name == "nt":
                    os.startfile(str(target))  # noqa: S606 —— 打开用户指定目录
                else:
                    subprocess.Popen(["xdg-open", str(target)])
        except OSError as e:
            raise BridgeError("PATH_OPEN_FAILED", f"打开目录失败：{e}") from None
        return {"ok": True, "path": str(target)}

    _bus.register("shell.open_folder", _shell_open_folder)

    # ---- 列出 / 读取 Agent 工作区运行产物 ----
    async def _workspace_list(p, _ws):
        try:
            return agent_service.list_workspace(str(p.get("path", "")))
        except agent_service.AgentError as e:
            raise BridgeError(e.code, e.message) from None

    async def _workspace_read(p, _ws):
        try:
            return await asyncio.to_thread(
                agent_service.read_workspace_file,
                str(p.get("path", "")),
                str(p.get("file", "")),
                p.get("max_bytes", 65536),
            )
        except agent_service.AgentError as e:
            raise BridgeError(e.code, e.message) from None

    async def _workspace_image(p, _ws):
        try:
            return await asyncio.to_thread(
                agent_service.read_workspace_image,
                str(p.get("path", "")),
                str(p.get("file", "")),
                p.get("max_bytes", 4_194_304),
            )
        except agent_service.AgentError as e:
            raise BridgeError(e.code, e.message) from None

    _bus.register("workspace.list", _workspace_list)
    _bus.register("workspace.read", _workspace_read)
    _bus.register("workspace.image", _workspace_image)
    _bus.register("browser.reload", _browser_reload)
    _bus.register("browser.navigate", _browser_navigate)
    _bus.register("browser.back", _browser_back)
    _bus.register("browser.forward", _browser_forward)
    _bus.register("browser.state", _browser_state)
    _bus.register("browser.tabs.list", _browser_tabs_list)
    _bus.register("browser.close", _browser_close)

    # ---- 原生浮动子窗口（v2.3.2，仅 Windows 窗口模式）----
    # 菜单/导航拖出顶栏后创建真正的顶层 OS 窗口（不再是被主窗口 WebView2 盖住的 HTML 浮层）。
    from . import float_service as _fs

    _fs.configure(lambda: _current_port, _bus.emit, lambda: _WINDOWED_UI)

    def _float_call(fn, *a, **kw):
        try:
            return fn(*a, **kw)
        except _fs.FloatError as e:
            raise BridgeError(e.code, e.message)

    async def _float_create(p, _ws):
        return await asyncio.to_thread(
            _float_call, _fs.create,
            str(p.get("key", "")), str(p.get("label", "")), str(p.get("kind", "menu")),
            str(p.get("menu", "")), str(p.get("nav", "首页")),
            p.get("x"), p.get("y"), p.get("width", 760), p.get("height", 480),
            str(p.get("url", "")), str(p.get("target", "")), str(p.get("session", "")), p.get("handoff"),
        )

    async def _float_close(p, _ws):
        return await asyncio.to_thread(_float_call, _fs.close, str(p.get("key", "")))

    async def _float_close_all(_p, _ws):
        return await asyncio.to_thread(_fs.close_all)

    async def _float_focus(p, _ws):
        return await asyncio.to_thread(_float_call, _fs.focus, str(p.get("key", "")))

    async def _float_minimize(p, _ws):
        return await asyncio.to_thread(_float_call, _fs.minimize, str(p.get("key", "")))

    async def _float_move(p, _ws):
        return await asyncio.to_thread(
            _float_call, _fs.move, str(p.get("key", "")), p.get("x", 0), p.get("y", 0)
        )

    async def _float_maximize(p, _ws):
        return await asyncio.to_thread(_float_call, _fs.maximize, str(p.get("key", "")))

    async def _float_drag_begin(p, _ws):
        return await asyncio.to_thread(
            _float_call, _fs.drag_begin, str(p.get("key", "")),
            p.get("sx", 0), p.get("sy", 0), p.get("ratio", 0.5), p.get("title_h", 0),
        )

    async def _float_resize(p, _ws):
        return await asyncio.to_thread(
            _float_call, _fs.resize, str(p.get("key", "")),
            p.get("width", 760), p.get("height", 480),
            p.get("x"), p.get("y"),
        )

    async def _float_get_rect(p, _ws):
        return await asyncio.to_thread(
            _float_call, _fs.get_rect, str(p.get("key", "")),
        )

    async def _float_list(_p, _ws):
        return await asyncio.to_thread(_fs.list_keys)

    async def _float_handoff(p, _ws):
        """取回主窗口脱离 Agent 时暂存的会话快照（弹出后即失效）；无则 handoff=None。"""
        key = str(p.get("key", ""))
        data = await asyncio.to_thread(_fs.take_handoff, key)
        return {"key": key, "handoff": data}

    # 浮动子窗口内嵌浏览器（拖出的浏览器标签）：父窗体是该浮窗，不影响主窗口标签
    async def _browser_attach_float(p, _ws):
        return await asyncio.to_thread(
            _float_call, _fs.browser_attach,
            str(p.get("key", "")), str(p.get("url", "")), p.get("rect") or {},
        )

    async def _browser_set_float_rect(p, _ws):
        return await asyncio.to_thread(
            _float_call, _fs.browser_set_rect, str(p.get("key", "")), p.get("rect") or {},
        )

    async def _browser_hide_float(p, _ws):
        return await asyncio.to_thread(
            _float_call, _fs.browser_hide, str(p.get("key", "")),
        )

    _bus.register("float.create", _float_create)
    _bus.register("float.close", _float_close)
    _bus.register("float.close_all", _float_close_all)
    _bus.register("float.focus", _float_focus)
    _bus.register("float.minimize", _float_minimize)
    _bus.register("float.move", _float_move)
    _bus.register("float.maximize", _float_maximize)
    _bus.register("float.drag_begin", _float_drag_begin)
    _bus.register("float.resize", _float_resize)
    _bus.register("float.get_rect", _float_get_rect)
    _bus.register("float.list", _float_list)
    _bus.register("float.handoff", _float_handoff)
    _bus.register("browser.attach_float", _browser_attach_float)
    _bus.register("browser.set_float_rect", _browser_set_float_rect)
    _bus.register("browser.hide_float", _browser_hide_float)


def _lan_ips() -> list:
    """枚举本机非环回 IPv4 地址（供「允许局域网设备访问」展示可访问地址）。

    优先 getaddrinfo（本机实际绑定地址）；失败回退 UDP 探测（sendto 223.1.1.1
    让内核选出口网卡 IP，跨平台且无需第三方依赖）。去重、排除 127.0.0.0/8 与 0.0.0.0。"""
    out: "list[str]" = []
    seen = set()

    def _add(ip: str) -> None:
        if ip and ip not in seen and not ip.startswith("127.") and ip != "0.0.0.0":
            seen.add(ip)
            out.append(ip)

    try:
        for info in socket.getaddrinfo(socket.gethostname(), None,
                                       socket.AF_INET, socket.SOCK_STREAM):
            _add(info[4][0])
    except Exception:
        pass
    if not out:
        try:
            s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            s.connect(("223.1.1.1", 80))
            _add(s.getsockname()[0])
            s.close()
        except Exception:
            pass
    return out


def _bridge_dist() -> Optional[Path]:
    """web/dist 位置：打包态优先 _MEIPASS/dist（PyInstaller add-data），开发态项目根/web/dist。"""
    cands = []
    meipass = getattr(sys, "_MEIPASS", None)
    if meipass:
        cands.append(Path(meipass) / "dist")
    cands += [
        Path(__file__).resolve().parent.parent / "web" / "dist",  # 开发：项目根/web/dist
        Path(__file__).resolve().parent.parent / "dist",         # 打包：exe 旁 dist/
    ]
    return next((d for d in cands if (d / "index.html").is_file()), None)


def start_bridge(port: int, host: str = "127.0.0.1"):
    """注册全部命令 + 起内置 HTTP 服务（daemon 线程，返回即已 serve_forever）。

    v2.1.4：取代旧的 build_app() + uvicorn.Config/Server —— 服务端零第三方框架依赖。
    v3.1.28：新增 host 参数（默认 127.0.0.1）；network_share 开启时传 0.0.0.0，
    局域网设备可经浏览器访问同一套前端与后端。
    v3.2.9：局域网访问不再裸开——非回环来源的 /api/token 返回 401，须先经
    /api/lan/login 用 lan_access_code 换 token（回环来源保持零摩擦，行为不变）。
    """
    global _ACTIVE_PORT, _http_srv, _http_host
    _ACTIVE_PORT = port
    _http_host = host
    canvas_assets_service.ensure_canvas_assets()  # 幂等 seed 画布能力资产（技能/知识/预置 Agent）
    _register_builtin_commands()
    _bus.start_loop()          # 常驻 asyncio loop（handler 全是 async）
    schedule_service.start_scheduler(_bus.emit)  # 工作流定时执行（应用内 daemon 线程）
    backup_service.start_backup_scheduler(_bus)   # Gitee 备份定时执行（应用内 daemon 线程）
    _token_mod.get_token()     # 确保 token 已生成（同源 /api/token 供前端读取）
    # 局域网共享已开启但还没有口令 → 立即生成一个（否则局域网设备全被挡在登录页外，
    # 且用户不知道去哪找口令；设置页会展示它）
    try:
        from . import settings_service as _ss_boot
        if _ss_boot.get_all().get("network_share") and not _token_mod.get_lan_code():
            _token_mod.set_lan_code("")
    except Exception:
        pass
    dist = _bridge_dist()
    srv = make_server(dist, port, _bus, _token_mod.get_token, _token_mod.validate,
                      host=host, lan_code_check=_token_mod.validate_lan_code)
    serve_in_thread(srv)
    _http_srv = srv
    if wait_ready(port, 5.0):
        print(f"[bridge] listening on {host}:{port}（stdlib HTTP + SSE）")
        print(f"[bridge] 静态服务: {dist if dist else '未找到 web/dist（先 pnpm build）'}")
    else:
        print(f"[bridge] 警告：{host}:{port} 5s 内未应答 /api/ping")
    return srv


def _restart_http_server(host: str) -> bool:
    """切换监听地址（network_share 开关）：先关旧 HTTP 服务、再按新 host 重建并重启。

    端口不变，仅换绑定地址。Windows 下两个活跃 TCP socket 不能同绑一个端口
    （SO_REUSEADDR 仅处理 TIME_WAIT，不允许多个活跃 bind），故必须「先关旧再开新」，
    期间有短暂空窗（毫秒级），本地 WebView2 的 SSE 长连接会断开，前端 EventSource
    自动退避重连即可（已内置）。asyncio loop / 事件广播 / 窗口 / 托盘均不中断。
    新服务未就绪时尽力回开旧 host（回退），保证界面不黑屏。返回是否成功切到新 host。"""
    global _http_srv, _http_host
    old = _http_srv
    old_host = _http_host
    try:
        if old is not None:
            try:
                old.shutdown()
            except Exception:
                pass
        new_srv = make_server(
            _bridge_dist(), _ACTIVE_PORT, _bus,
            _token_mod.get_token, _token_mod.validate, host=host,
            lan_code_check=_token_mod.validate_lan_code)
        serve_in_thread(new_srv)
        if wait_ready(_ACTIVE_PORT, 5.0):
            _http_srv = new_srv
            _http_host = host
            print(f"[bridge] HTTP 服务已切到 {host}:{_ACTIVE_PORT}")
            return True
        # 新服务未就绪：关掉它，回开旧 host（回退），尽力恢复原监听
        try:
            new_srv.server_close()
        except Exception:
            pass
        try:
            fb = make_server(
                _bridge_dist(), _ACTIVE_PORT, _bus,
                _token_mod.get_token, _token_mod.validate, host=old_host,
                lan_code_check=_token_mod.validate_lan_code)
            serve_in_thread(fb)
            if wait_ready(_ACTIVE_PORT, 5.0):
                _http_srv = fb
                print(f"[bridge] 切到 {host} 未就绪，已回退原监听 {old_host}:{_ACTIVE_PORT}")
            else:
                print(f"[bridge] 切到 {host} 未就绪，且回退 {old_host} 也失败")
        except Exception as e:
            print(f"[bridge] 回退监听异常：{e}")
        return False
    except Exception as e:
        print(f"[bridge] 重启 HTTP 服务异常，尝试回开 {old_host}：{e}")
        try:
            fb = make_server(
                _bridge_dist(), _ACTIVE_PORT, _bus,
                _token_mod.get_token, _token_mod.validate, host=old_host,
                lan_code_check=_token_mod.validate_lan_code)
            serve_in_thread(fb)
            if wait_ready(_ACTIVE_PORT, 5.0):
                _http_srv = fb
                _http_host = old_host
        except Exception:
            pass
        return False

def pick_mode(argv: "list[str]") -> str:
    """入口形态（纯函数，可测试）：
    - 打包态（frozen）：默认 "windowed"（pywebview 原生窗口，方案 A）；带 --service 参数 → "service"（服务 + 浏览器旧形态）
    - 开发态（python -m bridge.main）："service"（不弹窗口，避免打扰开发）"""
    if getattr(sys, "frozen", False) and "--service" not in argv:
        return "windowed"
    return "service"


# ---- 自定义窗口控件（v2.0.8 起窗口形态为无边框：web 顶栏驱动 移动/最大化/拉伸/关闭）----
# 坐标约定：pywebview 的 move/resize 与 .x/.y/.width/.height 均为「逻辑像素」
# （WinForms 后端内部乘窗口 DPI scale）；web 端 e.screenX/screenY 同为 DIP，增量直接可用。
_WINDOWED_UI = False  # 模块标志：run_windowed 创建窗口前置 True；app.env 命令返回
_WINDOW_MIN_W, _WINDOW_MIN_H = 960, 600  # 与 run_windowed 的 min_size 同源
# v2.0.20：窗口尺寸固定为主屏工作区的 80%（用户要求：不可拖拽拉伸，仅保留 最大化/还原）。
# v2.2.1：恢复可缩放 —— 用户要求「像 Windows 应用一样三边+四角可拉伸，但有最小尺寸」。
#   _FIXED_WINDOW_SIZE 不再钳死尺寸：仅保留为「初始尺寸」参考，_clamp_window_size 改为
#   按 _WINDOW_MIN_W/_WINDOW_MIN_H 钳制最小值（拉不破、也拉不小）。
_WINDOW_SIZE_RATIO = 0.8
_FIXED_WINDOW_SIZE: "tuple[int, int] | None" = None



def get_app_env() -> dict:
    """进程运行形态（web 端据此决定渲染 关闭X/最大化/拖移/拉伸 控件；非窗口形态不渲染）。
    v2.0.18：新增 version（单一来源 update_service.APP_VERSION；web 品牌区展示，取不到不渲染）。
    v2.2.3：新增 maximized（几何驱动）——页面重载后顶栏图标/拖拽还原仍与真实窗口状态一致。"""
    return {"windowed": _WINDOWED_UI, "frameless": _WINDOWED_UI, "platform": sys.platform,
            "native_browser": bool(_WINDOWED_UI and sys.platform == "win32"),
            "float_window": bool(_WINDOWED_UI and sys.platform == "win32"),
            "version": APP_VERSION,
            "maximized": bool(_WINDOWED_UI and sys.platform == "win32" and _is_window_maximized())}


def _active_window():
    """当前 pywebview 主窗口（非窗口形态 / 窗口未创建 → None）。"""
    try:
        import webview as _webview
        return _webview.windows[0] if _webview.windows else None
    except Exception:
        return None


def window_rect() -> Optional[dict]:
    """窗口位置/尺寸（逻辑像素，主屏基准虚拟桌面；v2.0.14 按 per-monitor scale 精确换算——
    窗口在副屏/混合缩放时不再漂移）。不可用返回 None。web 端以此基准驱动 move/resize。"""
    w = _active_window()
    if w is None:
        return None
    try:
        phys = _get_window_phys(w)
        if phys:
            lx, ly, lw, lh = _physical_to_logical(*phys, _monitor_info_safe())
            return {"x": lx, "y": ly, "width": lw, "height": lh}
        return {"x": int(w.x), "y": int(w.y), "width": int(w.width), "height": int(w.height)}
    except Exception:
        return None


def move_window(x: int, y: int) -> dict:
    """移动窗口（v2.0.14：单次原子 SetWindowPos，位置走 per-monitor 逻辑→物理换算，
    尺寸保持当前物理值不变；替代旧 pywebview w.move 两步路径）。"""
    w = _active_window()
    if w is None:
        return {"ok": False, "error": "window unavailable"}
    try:
        mons = _monitor_info_safe()
        px, py, _pw, _ph = _logical_to_physical(int(x), int(y), 0, 0, mons)
        # v2.0.16：顶栏拖拽流（60fps 连发）不串行等 120ms —— 同步 SetWindowPos 连发安全，
        # 落定延时留给一次性状态变更（settle 默认 True 的调用方）
        _set_window_geometry_phys(w, px, py, 0, 0, keep_size=True, settle=False)
        return {"ok": True}
    except Exception as e:
        return {"ok": False, "error": str(e)}


def _clamp_window_size(width, height) -> "tuple[int, int]":
    """尺寸钳制（纯函数可测）。
    v2.2.1：恢复可缩放 —— 不再钳死为固定尺寸，改为「不低于最小尺寸」钳制
    （_WINDOW_MIN_W/_WINDOW_MIN_H = 960×600 逻辑像素，与 run_windowed 的 min_size 同源）。
    v2.0.20 的固定尺寸模式（_FIXED_WINDOW_SIZE）已下线：用户要求窗口能像 Windows 应用
    一样拖边/拖角拉伸，但仍要保留最小宽高（不能无限拉小）。"""
    return max(int(width), _WINDOW_MIN_W), max(int(height), _WINDOW_MIN_H)


def resize_window(width, height) -> dict:
    w = _active_window()
    if w is None:
        return {"ok": False, "error": "window unavailable"}
    cw, ch = _clamp_window_size(width, height)
    try:
        # v2.0.14：原子 SetWindowPos（旧 pywebview w.resize 两步路径的快连发隐患一并消除）；
        # 位置保持当前物理值，逻辑尺寸 × 当前所在显示器 scale 换算
        mons = _monitor_info_safe()
        phys = _get_window_phys(w) or (0, 0, int(cw), int(ch))
        s_anchor = _monitor_scale_at(phys[0], phys[1], mons)
        _set_window_geometry_phys(w, phys[0], phys[1], int(round(cw * s_anchor)), int(round(ch * s_anchor)))
        return {"ok": True, "width": cw, "height": ch}
    except Exception as e:
        return {"ok": False, "error": str(e)}


_MAX_STATE = {"maximized": False, "saved": None}


def _monitor_info() -> "list[dict]":
    """各显示器信息（v2.0.14 混合 DPI 修复）：{mon:物理边界, work:物理工作区, primary:bool, scale:自身缩放}。

    Per-Monitor-DPI aware 进程里 EnumDisplayMonitors/GetMonitorInfoW 返回物理坐标；
    每屏 scale 用 GetDpiForMonitor（MMD 精确值），任何环节失败回退窗口 GetDpiForWindow。"""
    import ctypes
    user32 = ctypes.windll.user32

    class RECT(ctypes.Structure):
        _fields_ = [("left", ctypes.c_long), ("top", ctypes.c_long),
                    ("right", ctypes.c_long), ("bottom", ctypes.c_long)]

    class MONITORINFO(ctypes.Structure):
        _fields_ = [("cbSize", ctypes.c_uint32), ("rcMonitor", RECT),
                    ("rcWork", RECT), ("dwFlags", ctypes.c_uint32)]

    raw: "list[tuple[object, tuple, tuple, bool]]" = []

    def cb(hMon, _hdc, _lprc, _dw):
        mi = MONITORINFO()
        mi.cbSize = ctypes.sizeof(MONITORINFO)
        user32.GetMonitorInfoW(hMon, ctypes.byref(mi))
        mon = (mi.rcMonitor.left, mi.rcMonitor.top,
               mi.rcMonitor.right - mi.rcMonitor.left, mi.rcMonitor.bottom - mi.rcMonitor.top)
        work = (mi.rcWork.left, mi.rcWork.top,
                mi.rcWork.right - mi.rcWork.left, mi.rcWork.bottom - mi.rcWork.top)
        raw.append((hMon, mon, work, bool(mi.dwFlags & 1)))
        return True

    _cb_type = ctypes.WINFUNCTYPE(ctypes.c_int, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_ulong)
    user32.EnumDisplayMonitors(None, None, _cb_type(cb), None)

    fallback = _window_dpi_scale()  # 窗口 scale 作兜底（主屏单屏常见 1.0/1.25）
    out: "list[dict]" = []
    for hMon, mon, work, is_primary in raw:
        out.append({"mon": mon, "work": work, "primary": is_primary,
                    "scale": _monitor_scale(hMon, fallback)})
    return out


def _monitor_info_safe() -> "list[dict]":
    """_monitor_info 的异常安全版（非 Windows / 枚举失败 → []，调用方走降级路径）。"""
    try:
        return _monitor_info()
    except Exception:
        return []


def _fixed_window_geometry() -> "tuple[int, int, int, int]":
    """初始窗口几何（逻辑像素，x, y, w, h）。
    - 窗口铺满屏幕（settings.window_fullscreen，默认 True）：铺满主屏**工作区**（rcWork，
      不盖任务栏）→ 返回整块工作区矩形；
    - 关闭时：工作区 80% 居中（旧行为）。
    不依赖窗口已创建（create_window 前置调用）；枚举失败回退 1280×800（≈1600×1000 屏的 80%）。
    纯计算、无副作用（可单测）。"""
    mons = _monitor_info_safe()
    if mons:
        pick = next((m for m in mons if m.get("primary")), mons[0])
        wl, wt, ww, wh = pick["work"]
        try:
            lx, ly, lw, lh = _physical_to_logical(wl, wt, ww, wh, mons)
        except Exception:  # 换算异常：按物理值直接用（单屏 100% 缩放下二者等价）
            lx, ly, lw, lh = int(wl), int(wt), int(ww), int(wh)
        if _window_fullscreen_enabled():
            # 铺满 = 整块工作区（不盖任务栏）
            return (int(lx), int(ly), int(lw), int(lh))
        fw = max(1, int(round(lw * _WINDOW_SIZE_RATIO)))
        fh = max(1, int(round(lh * _WINDOW_SIZE_RATIO)))
        return (int(lx) + (int(lw) - fw) // 2, int(ly) + (int(lh) - fh) // 2, fw, fh)
    return (0, 0, 1280, 800)


def _window_fullscreen_enabled() -> bool:
    """窗口铺满屏幕开关（settings.window_fullscreen）；读取失败 → True（默认开启）。"""
    try:
        from . import settings_service
        return bool(settings_service.get_all().get("window_fullscreen", True))
    except Exception:
        return True


def _apply_dwm_corner_preference(hwnd: int, rounded: bool) -> None:
    """Win11 窗口圆角偏好（DWMWA_WINDOW_CORNER_PREFERENCE=33）：0=默认（系统圆角）/ 1=关（直角）。
    仅 Windows 10 20H1+ / Win11 支持；老系统调用返回 FALSE 时静默忽略（保持系统默认）。
    rounded=True 时不主动写（默认即圆角）。"""
    if sys.platform != "win32":
        return
    try:
        import ctypes
        user32 = ctypes.WinDLL("user32", use_last_error=True)
        dwm = ctypes.WinDLL("dwmapi", use_last_error=True)
        val = ctypes.c_int(0 if rounded else 1)
        dwm.DwmSetWindowAttribute(ctypes.c_void_p(int(hwnd)), 33,
                                   ctypes.byref(val), ctypes.sizeof(val))
    except Exception as ex:  # 旧系统/权限异常：不阻断窗口
        print(f"[bridge] DWM 圆角偏好设置跳过（{ex}）")



#: v2.0.18：_monitor_info 结果缓存（TTL 30s）——拖拽流每帧 _monitor_info（EnumDisplayMonitors
#: + GetDpiForMonitor）开销可观且结果低频变化（显示器插拔/缩放变更 <30s），缓存续缓拖拽流
#: 的 CPU/GC 压力；_monitor_info_cached 命中即返回同一 list（调用方只读，不共享可变引用）。
_MONITOR_CACHE: "tuple[float, list] | None" = None
_MONITOR_TTL = 30.0


def _monitor_info_cached() -> "list[dict]":
    """_monitor_info_safe 的带 TTL 缓存版（流式路径 set_window_rect 用；一次性状态变更仍走
    _monitor_info_safe 现枚举，保证 maximize/restore 读到真实工作区）。"""
    global _MONITOR_CACHE
    now = time.monotonic()
    if _MONITOR_CACHE and now - _MONITOR_CACHE[0] < _MONITOR_TTL:
        return _MONITOR_CACHE[1]
    info = _monitor_info_safe()
    _MONITOR_CACHE = (now, info)
    return info


def _monitor_scale(hMon, fallback: float = 1.0) -> float:
    """单显示器 scale（GetDpiForMonitor / 96；Win10+ 有，异常/不支持回退 fallback）。"""
    try:
        import ctypes
        user32 = ctypes.windll.user32
        dpi = ctypes.c_uint32()
        r = user32.GetDpiForMonitor(hMon, 0, ctypes.byref(dpi), None)  # MDT_EFFECTIVEDPI = 0
        if r == 0 and dpi.value >= 96:
            return dpi.value / 96.0
    except Exception:
        pass
    return float(fallback)


def _win_work_areas() -> "list[tuple[tuple[int, int, int, int], tuple[int, int, int, int]]]":
    """各显示器 (物理边界, 物理工作区)。兼容旧调用/单测契约（tuple 形式）。"""
    return [(m["mon"], m["work"]) for m in _monitor_info_safe()]


# ---- v2.0.14 混合 DPI 坐标模型（纯函数，可单测；mons 为 _monitor_info 输出）----
# 模型（Windows 真实行为）：逻辑虚拟桌面以主屏物理原点为 (0,0)；
# 显示器 m 的逻辑位置 = (L_m/s_p, T_m/s_p)（s_p = 主屏 scale，位置按主屏比例映射），
# 逻辑尺寸 = (W_m/s_m, H_m/s_m)（自身 scale）。窗口尺寸按其左上角所在显示器的 scale 换算。

def _pick_logical_monitor(x, y, w, h, mons, sp) -> "dict | None":
    """逻辑左上角（退化：中心 → 主屏）落在哪个显示器。纯函数。"""
    pts = [(x, y)]
    if w and h:
        pts.append((x + w / 2.0, y + h / 2.0))
    for px, py in pts:
        for m in mons:
            L, T, W, H = m["mon"]
            s = float(m.get("scale") or sp) or 1.0
            ll, lt = L / sp, T / sp
            if ll <= px < ll + W / s and lt <= py < lt + H / s:
                return m
    return next((m for m in mons if m.get("primary")), None)


def _pick_physical_monitor(px, py, pw, ph, mons) -> "dict | None":
    """物理左上角（退化：中心 → 主屏）落在哪个显示器。纯函数。"""
    pts = [(px, py)]
    if pw and ph:
        pts.append((px + pw / 2.0, py + ph / 2.0))
    for cx, cy in pts:
        for m in mons:
            L, T, W, H = m["mon"]
            if L <= cx < L + W and T <= cy < T + H:
                return m
    return next((m for m in mons if m.get("primary")), None)


def _logical_to_physical(x, y, w, h, mons) -> "tuple[int, int, int, int]":
    """逻辑坐标（浏览器 screenX/screenY 同空间，主屏基准）→ 目标显示器物理坐标（SetWindowPos 入参）。
    锚点 = 逻辑左上角所在显示器：phys = L + (x − L/s_p) × s_m。无显示器信息 → 按主屏 scale 直乘（单屏退化）。"""
    if not mons:
        return int(round(x)), int(round(y)), int(round(w)), int(round(h))
    primary = next((m for m in mons if m.get("primary")), mons[0])
    sp = float(primary.get("scale") or 1.0) or 1.0
    target = _pick_logical_monitor(x, y, w, h, mons, sp)
    if target is None:
        s = sp
        return (int(round(x * s)), int(round(y * s)), int(round(w * s)), int(round(h * s)))
    L, T, W, H = target["mon"]
    s = float(target.get("scale") or sp) or 1.0
    return (int(round(L + (x - L / sp) * s)),
            int(round(T + (y - T / sp) * s)),
            int(round(w * s)),
            int(round(h * s)))


def _physical_to_logical(px, py, pw, ph, mons) -> "tuple[int, int, int, int]":
    """窗口物理矩形（GetWindowRect）→ 逻辑坐标（_logical_to_physical 的逆；window_rect / 最大化判定用）。
    无显示器信息 → 主屏 scale 直除（单屏退化 = 旧行为）。"""
    if not mons:
        return int(round(px)), int(round(py)), int(round(pw)), int(round(ph))
    primary = next((m for m in mons if m.get("primary")), mons[0])
    sp = float(primary.get("scale") or 1.0) or 1.0
    target = _pick_physical_monitor(px, py, pw, ph, mons)
    if target is None:
        s = sp
        return (int(round(px / s)), int(round(py / s)), int(round(pw / s)), int(round(ph / s)))
    L, T, W, H = target["mon"]
    s = float(target.get("scale") or sp) or 1.0
    return (int(round(L / sp + (px - L) / s)),
            int(round(T / sp + (py - T) / s)),
            int(round(pw / s)),
            int(round(ph / s)))


def _get_window_phys(w) -> "tuple[int, int, int, int] | None":
    """窗口物理矩形（GetWindowRect；失败 None）。"""
    try:
        import ctypes
        user32 = ctypes.windll.user32

        class _R(ctypes.Structure):
            _fields_ = [("l", ctypes.c_long), ("t", ctypes.c_long),
                        ("r", ctypes.c_long), ("b", ctypes.c_long)]

        rc = _R()
        if not user32.GetWindowRect(_handle_int(w), ctypes.byref(rc)):
            return None
        return (rc.l, rc.t, rc.r - rc.l, rc.b - rc.t)
    except Exception:
        return None


def _monitor_scale_at(px, py, mons) -> float:
    """物理点 (px, py) 所在显示器 scale（回退主屏 → 1.0）。"""
    m = _pick_physical_monitor(px, py, 0, 0, mons) or next((x for x in mons if x.get("primary")), None)
    return float(m.get("scale") or 1.0) if m else 1.0


import threading as _threading

_geo_lock = _threading.Lock()


def _set_window_geometry_phys(w, px, py, pw, ph, keep_size: bool = False,
                              settle: bool = True) -> None:
    """单次原子 SetWindowPos（**物理**入参；位置+大小一次提交）。
    为什么不用 pywebview 的 w.move()+w.resize() 两步：
    - 两步跨线程 .NET Invoke 快速连发时，WinForms UI 线程未消化完上一笔 WM_MOVE/WM_SIZE，
      第二笔被丢弃/半应用（v2.0.10 冒烟实测：快连点还原不生效，慢速则正常）；
    - 后端 resize 内部读 Location 决定固定点，跨线程读到旧值会把窗口钉回错误位置。
    串行锁保证原子性；ShowWindow(Normal) 清残留 showCmd（仅 settle=True 一次性路径——
    流式路径 60fps 每笔 ShowWindow 会强制重绘触发闪烁，v2.0.17 移除）。
    v2.0.18：SetWindowPos 的 SWP_SHOWWINDOW（0x40）位同样仅 settle=True 携带
    （流式每笔强制 show 语义 = 每帧重绘压力，与 ShowWindow(Normal) 同因）。
    keep_size=True 时忽略 pw/ph，保持窗口当前物理尺寸（move 用）。
    settle（v2.0.16）：120ms 落定延时 —— 仅「一次性状态变更」（最大化/还原/单条 resize）需要，
    给 WebView2 布局留消化时间；**连续拖拽流**（顶栏 move / 边缘 set_rect，60fps）置 False：
    直接 SetWindowPos 是同步 Win32 调用（非 .NET Invoke），连发无吞包，120ms 串行会把拖动
    限速到 8Hz（明显滞后）并堵满 FIFO 队列（其他命令如 tool.grid 排队超时）。"""
    import ctypes
    import time
    with _geo_lock:
        user32 = ctypes.windll.user32
        handle = _handle_int(w)
        if keep_size:
            cur = _get_window_phys(w)
            pw, ph = (cur[2], cur[3]) if cur else (int(pw), int(ph))
        # 0x04 NOZORDER | 0x40 SHOWWINDOW | 0x10 NOACTIVATE。
        # v2.0.18：SHOWWINDOW 仅一次性（settle=True）路径携带——流式 60fps 每笔强制 show 语义
        # 触发重绘是拉伸闪烁根因之一（与 v2.0.17 去每帧 ShowWindow(Normal) 同因）；
        # settle 路径保留（清残留 showCmd + 其后显式 ShowWindow(Normal) 双保险）。
        flags = 0x04 | (0x40 if settle else 0) | 0x10
        user32.SetWindowPos(handle, None, int(px), int(py), int(pw), int(ph), flags)
        if settle:
            user32.ShowWindow(handle, 1)  # SW_SHOWNORMAL：清残留 Maximized/Minimized 状态
            time.sleep(0.12)  # 让 UI 线程消化 WM_MOVE/WM_SIZE，下一笔才不会被吞


def _set_window_geometry(w, x, y, ww, hh, settle: bool = True) -> None:
    """**逻辑**入参（web 端 screenX/screenY 同空间，主屏基准）的窗口几何应用：
    v2.0.14 经 per-monitor scale 模型换算成物理后原子提交（混合 DPI 跨屏不再漂移；
    无显示器信息时退化为单屏主 scale 直乘 = 旧行为）。settle 见 _set_window_geometry_phys。"""
    mons = _monitor_info_safe()
    px, py, pw, ph = _logical_to_physical(x, y, ww, hh, mons)
    _set_window_geometry_phys(w, px, py, pw, ph, settle=settle)


def _handle_int(w) -> int:
    """WinForms 句柄 → 原生 int。pythonnet 下 Handle 是 .NET IntPtr（须 .ToInt32()；
    Python int() 不能直接解析 .NET 结构体）；非冻结/测试环境裸 int 兜底。"""
    h = w.native.Handle
    return h.ToInt32() if hasattr(h, "ToInt32") else int(h)


def _window_dpi_scale() -> float:
    """窗口所在显示器 scale（GetDpiForWindow/96 —— 与 WinForms 后端 move/resize 换算同源）。
    任何异常回退 1.0（宁可目标略偏，也不允许 None 导致落回原生最大化）。"""
    w = _active_window()
    if w is None:
        return 1.0
    try:
        import ctypes
        dpi = ctypes.windll.user32.GetDpiForWindow(_handle_int(w))
        return (dpi / 96.0) if dpi >= 96 else 1.0
    except Exception:
        return 1.0


def _win_maximize_target():
    """窗口所在显示器工作区的**逻辑**目标（v2.0.14：per-monitor scale 精确换算；
    旧版 物理÷窗口scale 在混合 DPI 下漂移）。**永不返回 None**：
    枚举失败时回退主屏全屏（GetSystemMetrics 物理值 → 主屏 scale 换算）。Windows 路径不使用
    原生 w.maximize()（无边框原生最大化 → showCmd=Maximized，其后紧跟的手动 SetWindowPos
    会被 Windows 忽略 = v2.0.9「第二次点击不响应」的根因）。"""
    mons = _monitor_info_safe()
    w = _active_window()
    if mons:
        phys = _get_window_phys(w) if w is not None else None
        pick = _pick_physical_monitor(*phys, mons) if phys else next((m for m in mons if m.get("primary")), mons[0])
        wl, wt, ww, wh = pick["work"]
        return _physical_to_logical(wl, wt, ww, wh, mons)
    # 兜底：主屏全屏（物理值 → 逻辑）
    import ctypes
    user32 = ctypes.windll.user32
    sw = user32.GetSystemMetrics(0)  # SM_CXSCREEN（主屏物理宽）
    sh = user32.GetSystemMetrics(1)  # SM_CYSCREEN（主屏物理高）
    sp = float(next((m.get("scale") for m in mons if m.get("primary")), 1.0)) or 1.0
    return (0, 0, int(round(sw / sp)), int(round(sh / sp)))


def _is_maximized_geometry(rect, target, tol=8) -> bool:
    """几何判定：当前窗口 rect 是否 ≈ 某显示器工作区目标（move/resize 入参空间，±tol 逻辑 px）。
    纯函数（可单测）。用途：最大化 toggle 不信任标志位——页面重载/任务栏往返/最大化中
    手动改大小都会让标志与真实几何脱节；按几何判定则每次点击幂等自愈。"""
    if not rect or not target:
        return False
    return (abs(rect["x"] - target[0]) <= tol and abs(rect["y"] - target[1]) <= tol
            and abs(rect["width"] - target[2]) <= tol and abs(rect["height"] - target[3]) <= tol)


def _rects_near(a, b, tol=8) -> bool:
    """(l,t,w,h) 四元组近似相等（原生坐标空间，纯函数可单测）。"""
    return bool(a and b and all(abs(a[i] - b[i]) <= tol for i in range(4)))


def _pick_work_area_for_rect(phys_rect, mons) -> "tuple[int, int, int, int] | None":
    """纯函数：窗口物理 rect 所在显示器的工作区 (l,t,w,h)。
    v2.2.3 双屏修复的兜底路径：优先用 MonitorFromWindow（Windows 直接告诉我们在哪块屏）；
    拿不到原生显示器句柄时退到这里——按左上角/中心点选屏，都不在则取中心最近的一块。
    关键：必须在**同一坐标空间**里选屏（mons 与 phys_rect 都来自 GetWindowRect/EnumDisplayMonitors），
    旧版把物理 rect 先换算成逻辑再回推，混合 DPI / 副屏在主屏右侧时会把目标推回主屏。"""
    if not phys_rect or not mons:
        return None
    l, t, w, h = (int(v) for v in phys_rect)
    cx, cy = l + w / 2.0, t + h / 2.0
    best = None
    best_area = -1
    best_dist = None
    for m in mons:
        ml, mt, mw, mh = m["mon"]
        # 与 Windows MonitorFromWindow 的语义一致：窗口跨屏时取**重叠面积最大**的那块屏
        iw = max(0, min(l + w, ml + mw) - max(l, ml))
        ih = max(0, min(t + h, mt + mh) - max(t, mt))
        area = iw * ih
        dx = max(ml - cx, 0, cx - (ml + mw))
        dy = max(mt - cy, 0, cy - (mt + mh))
        dist = dx * dx + dy * dy
        if area > best_area or (area == best_area and (best_dist is None or dist < best_dist)):
            best, best_area, best_dist = m, area, dist
    return tuple(int(v) for v in best["work"]) if best else None


def _window_work_area(w=None) -> "tuple[int, int, int, int] | None":
    """窗口当前所在显示器的工作区（原生 API，与 GetWindowRect 同一坐标空间）。
    v2.2.3：最大化/还原都以此为准——副屏最大化不再因为逻辑坐标换算跑回主屏。"""
    try:
        import ctypes
        handle = _handle_int(w if w is not None else _active_window())
        if not handle:
            return None

        class _R(ctypes.Structure):
            _fields_ = [("left", ctypes.c_long), ("top", ctypes.c_long),
                        ("right", ctypes.c_long), ("bottom", ctypes.c_long)]

        class _MI(ctypes.Structure):
            _fields_ = [("cbSize", ctypes.c_uint32), ("rcMonitor", _R),
                        ("rcWork", _R), ("dwFlags", ctypes.c_uint32)]

        user32 = ctypes.windll.user32
        hmon = user32.MonitorFromWindow(handle, 2)  # MONITOR_DEFAULTTONEAREST
        if not hmon:
            return None
        mi = _MI()
        mi.cbSize = ctypes.sizeof(_MI)
        if not user32.GetMonitorInfoW(hmon, ctypes.byref(mi)):
            return None
        return (mi.rcWork.left, mi.rcWork.top,
                mi.rcWork.right - mi.rcWork.left, mi.rcWork.bottom - mi.rcWork.top)
    except Exception:
        return None


def _is_window_maximized(w=None) -> bool:
    """当前窗口几何是否「铺满」所在显示器工作区（±8px；与 flag 无关，页面重载后依然准）。
    最大化目标恒为工作区（rcWork，不盖任务栏），与 window_fullscreen 开关无关。"""
    if w is None:
        w = _active_window()
    cur = _get_window_phys(w)
    if not cur:
        return False
    work = _window_work_area(w)
    if work is None:
        work = _pick_work_area_for_rect(cur, _monitor_info_safe())
    return _rects_near(cur, work)


def _restore_geometry_for_work(work, mons=None) -> "tuple[int, int, int, int]":
    """无 saved 几何时的还原目标：该显示器工作区的 80% 居中，且不小于窗口最小尺寸。
    mons 可注入以便纯函数单测（默认现枚举显示器）。"""
    wl, wt, ww, wh = (int(v) for v in work)
    s = _monitor_scale_at(wl, wt, _monitor_info_safe() if mons is None else mons)
    fw = max(int(_WINDOW_MIN_W * s), int(round(ww * _WINDOW_SIZE_RATIO)))
    fh = max(int(_WINDOW_MIN_H * s), int(round(wh * _WINDOW_SIZE_RATIO)))
    fw, fh = min(fw, ww), min(fh, wh)
    return (wl + (ww - fw) // 2, wt + (wh - fh) // 2, fw, fh)


def toggle_maximize() -> dict:
    """最大化/还原 toggle（几何驱动，幂等自愈）。
    Windows：读当前几何 vs 工作区目标判定 已/未最大化 → 手动 move/resize（WindowState 保持
    Normal，避开无边框原生最大化盖任务栏；_MAX_STATE.saved 仅作「最大化前几何」缓存）。
    无论此前点过几次、是否重载页面/动过任务栏，结果都由真实几何决定，不存在失步卡死态。
    macOS/Linux：原生 maximize()/restore()（无边框下行为正常，保留标志位配对）。
    返回 {"maximized": bool} 供 web 端切换图标。"""
    global _MAX_STATE
    w = _active_window()
    if w is None:
        return {"ok": False, "error": "window unavailable"}
    try:
        if sys.platform == "win32":
            # v2.2.3：目标显示器由 Win32 MonitorFromWindow 直接给出（副屏不再误判为主屏），
            # 全程用 GetWindowRect/GetMonitorInfoW 的同一坐标空间提交，不再做逻辑↔物理回推。
            # v3.2.9：最大化目标恒为工作区（rcWork，不盖任务栏）——「铺满屏幕」即铺满工作区，
            # window_fullscreen 开关只决定初始几何（100% vs 80% 居中）与圆角，不影响最大化目标。
            cur = _get_window_phys(w)
            target = _window_work_area(w)
            if target is None:
                target = _pick_work_area_for_rect(cur, _monitor_info_safe())
            if cur is None or target is None:
                return {"ok": False, "error": "window unavailable"}
            if _rects_near(cur, target):
                # 处于最大化 → 还原到此前几何（saved 缺失：当前屏工作区 80% 居中）
                x, y, ww, hh = _MAX_STATE.get("saved") or _restore_geometry_for_work(target)
                _set_window_geometry_phys(w, x, y, ww, hh)
                _MAX_STATE = {"saved": None}
                return {"ok": True, "maximized": False}
            # 非最大化 → 最大化（先缓存当前几何供还原）
            _MAX_STATE = {"saved": cur}
            _set_window_geometry_phys(w, target[0], target[1], target[2], target[3])
            return {"ok": True, "maximized": True}
        # macOS / Linux：原生最大化/还原（标志位配对；无边框在 cocoa/gtk 下行为正常）
        if _MAX_STATE.get("maximized"):
            w.restore()
            _MAX_STATE = {"maximized": False, "saved": None}
            return {"ok": True, "maximized": False}
        w.maximize()
        _MAX_STATE = {"maximized": True, "saved": None}
        return {"ok": True, "maximized": True}
    except Exception as e:
        return {"ok": False, "error": str(e)}


def set_window_rect(x, y, w, h) -> dict:
    """窗口几何原子设置（位置+大小一次 SetWindowPos；边缘左缘/左下拖拽用——先挪左上角再改宽，
    两步分开快连发会被 UI 线程吞一笔）。尺寸走 _clamp_window_size（与 window.resize 同源）。
    v2.0.18：拖拽流（settle=False）几何逐像素不变时直接 no-op（不触 Win32 重入）；
    流式路径用 _monitor_info_cached 避免每帧 EnumDisplayMonitors+GetDpiForMonitor。"""
    w_win = _active_window()
    if w_win is None:
        return {"ok": False, "error": "window unavailable"}
    try:
        cw, ch = _clamp_window_size(w, h)
        # v2.0.16：边缘拖拽流（连续 set_rect）不串行等 120ms（同上：同步 SetWindowPos 连发安全）
        mons = _monitor_info_cached()
        px, py, pw, ph = _logical_to_physical(int(x), int(y), cw, ch, mons)
        cur = _get_window_phys(w_win)
        if cur and cur[0] == px and cur[1] == py and cur[2] == pw and cur[3] == ph:
            # 无变化 no-op：几何完全一致才不触 Win32（v2.0.20：固定尺寸下尺寸恒等，
            # 若只比尺寸会把「纯位置变化」误判为 no-op —— 位置也必须参与比较）
            return {"ok": True, "x": int(x), "y": int(y), "width": cw, "height": ch, "noop": True}
        _set_window_geometry_phys(w_win, px, py, pw, ph, settle=False)
        # v2.0.19：每笔拉伸帧刷新看门狗时间戳（正常拖拽永不触发 3s 超时）
        if _DRAG_REDRAW["active"]:
            _DRAG_REDRAW["last"] = time.monotonic()
        return {"ok": True, "x": int(x), "y": int(y), "width": cw, "height": ch}
    except Exception as e:
        return {"ok": False, "error": str(e)}


# ---- v2.0.19：拖拽期间挂起 WM_SETREDRAW，消除「几何已变 / WebView2 内容未合成」的露底闪烁 ----
# SetWindowPos 是同步 Win32 调用（外框瞬间变化），而 WebView2 内容合成是异步的；
# 快速拉伸时新暴露的条带先画窗体背景、下一帧才被内容覆盖 → 肉眼可见闪烁。
# 拖拽开始时 SendMessageTimeout(WM_SETREDRAW,0) 挂起绘制（含子窗口），结束时恢复并整体刷新。
_DRAG_REDRAW: dict = {"hwnd": 0, "active": False, "last": 0.0,
                      "lock": _threading.Lock(), "watchdog": None}


def _drag_watchdog(hwnd: int, token: object) -> None:
    """兜底看门狗：drag_end 丢失（页面崩溃/WS 断线/鼠标在窗口外释放）时强制恢复重绘，
    避免窗口永久「冻结」在 WM_SETREDRAW=0。3s 无新活动（正常拖拽每帧 set_rect 刷新）即脱手。"""
    import time as _t
    while True:
        _t.sleep(0.5)
        with _DRAG_REDRAW["lock"]:
            if not _DRAG_REDRAW["active"] or _DRAG_REDRAW["hwnd"] != hwnd:
                return
            if _t.monotonic() - _DRAG_REDRAW["last"] > 3.0:
                _DRAG_REDRAW["active"] = False
                _DRAG_REDRAW["watchdog"] = None
                force = True
            else:
                force = False
        if force:
            print("[bridge] 拖拽重绘看门狗超时：自动恢复 WM_SETREDRAW")
            _apply_drag_redraw(hwnd, False)
            return


def _apply_drag_redraw(hwnd: int, suspend: bool) -> dict:
    """对窗口发送 WM_SETREDRAW；恢复时整体失效重绘。
    SendMessageTimeout 带 1s 上限，避免 UI 线程忙时 worker 永久阻塞。
    v2.0.20：**只处理顶层窗体，不再遍历子窗口**——WebView2 宿主窗口被 WM_SETREDRAW=0
    冻结合成后，恢复时可能整片空白（v2.0.19 实测「点击左上角黑/白屏」的直接原因）。
    顶层挂起只影响窗体背景绘制，露底条带仍由 GCLP_HBRBACKGROUND 兜底同色。"""
    if sys.platform != "win32":
        return {"ok": False, "error": "win32 only"}
    try:
        import ctypes
        from ctypes import wintypes
        user32 = ctypes.WinDLL("user32", use_last_error=True)
        WM_SETREDRAW = 0x000B
        RDW_INVALIDATE, RDW_ALLCHILDREN, RDW_ERASE, RDW_FRAME = 0x0001, 0x0080, 0x0004, 0x0400
        SMTO_ABORTIFHUNG = 0x0002
        user32.SendMessageTimeoutW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM,
                                               wintypes.LPARAM, wintypes.UINT, wintypes.UINT,
                                               ctypes.c_void_p]
        user32.SendMessageTimeoutW.restype = ctypes.c_ssize_t

        user32.SendMessageTimeoutW(wintypes.HWND(int(hwnd)), WM_SETREDRAW,
                                   0 if suspend else 1, 0, SMTO_ABORTIFHUNG, 1000, None)
        if not suspend:
            user32.RedrawWindow(wintypes.HWND(int(hwnd)), None, None,
                                RDW_INVALIDATE | RDW_ALLCHILDREN | RDW_ERASE | RDW_FRAME)
        return {"ok": True, "suspend": suspend, "windows": 1}
    except Exception as e:
        return {"ok": False, "error": str(e)}


def drag_begin() -> dict:
    """拖拽流开始：挂起重绘 + 启动看门狗（重复调用只刷新活动时间戳）。"""
    w = _active_window()
    if w is None:
        return {"ok": False, "error": "window unavailable"}
    hwnd = _handle_int(w)
    with _DRAG_REDRAW["lock"]:
        first = not _DRAG_REDRAW["active"]
        if first:
            r = _apply_drag_redraw(hwnd, True)
            if not r.get("ok"):
                return r
            _DRAG_REDRAW["hwnd"] = hwnd
            _DRAG_REDRAW["active"] = True
            _DRAG_REDRAW["watchdog"] = _threading.Thread(
                target=_drag_watchdog, args=(hwnd, object()), daemon=True, name="drag-redraw-watch")
            _DRAG_REDRAW["watchdog"].start()
        _DRAG_REDRAW["last"] = time.monotonic()
    return {"ok": True, "active": True}


def drag_end() -> dict:
    """拖拽流结束：恢复重绘 + 停看门狗（未拖拽时 no-op，便于 mouseup 无条件调用）。"""
    with _DRAG_REDRAW["lock"]:
        if not _DRAG_REDRAW["active"]:
            return {"ok": True, "noop": True}
        hwnd = _DRAG_REDRAW["hwnd"]
        _DRAG_REDRAW["active"] = False
        _DRAG_REDRAW["watchdog"] = None
    return _apply_drag_redraw(hwnd, False)


def minimize_window() -> dict:
    w = _active_window()
    if w is None:
        return {"ok": False, "error": "window unavailable"}
    try:
        w.minimize()  # 原生最小化（winforms 后端 Invoke 线程 marshaling；任务栏图标可还原/关闭兜底）
        return {"ok": True}
    except Exception as e:
        return {"ok": False, "error": str(e)}


# Win32 子类过程引用表（handle → 过程对象；必须持引用防 GC 回收，回收后回调野指针崩）
_SUBCLASS_PROCS: "dict[int, object]" = {}
# 子类回调（UI 线程）应用的 .NET 值：handle → {"bg": 预计算的 Color 对象, "min_applied": bool}
# （.NET 值在 worker 线程预计算——静态 FromArgb 调用安全；属性写只能发生在 UI 线程，
#  跨线程写 WinForms 属性即使关了检查也会死锁全进程，v2.0.17 实测）
_SUBCLASS_NET_VALUES: "dict[int, dict]" = {}

# v2.0.19：comctl32.SetWindowSubclass 在 PyInstaller frozen 环境静默失败（ICC 已初始化、
# GetLastError=0，实测 v2.0.17 记录）→ 增加 GWLP_WNDPROC 兜底。两者都把回调注册到
# _SUBCLASS_PROCS（供背景色/MinimumSize 归一化判定「钩子已装」），但转发路径不同：
#   comctl32 → DefSubclassProc；GWLP_WNDPROC → CallWindowProcW(原始 WndProc)。
_SUBCLASS_FORWARD: "dict[int, object]" = {}
_ORIGINAL_WNDPROC: "dict[int, int]" = {}


def _hwnd_key(hwnd) -> int:
    """ctypes 回调里的 hwnd 可能是 int 或 c_void_p（依 argtypes 而定），统一取整数键。"""
    if isinstance(hwnd, int):
        return hwnd
    return int(getattr(hwnd, "value", 0) or 0)


def _install_closing_hook() -> None:
    """v2.0.15/17/19：Win32 消息钩子统一处理：
    - WM_CLOSE / WM_SYSCOMMAND(SC_CLOSE)：「关闭后进入最小化」开启 → 吞掉并最小化驻留托盘；
      关闭 → 放行（旧语义：窗口销毁 → 退出进程）。事件时读盘判定（改设置即时生效）。
    - WM_USER+100（wParam=0xRRGGBB）/ WM_USER+101：在 **UI 线程** 应用窗体 BackColor /
      MinimumSize（worker 线程只 PostMessage 异步触发——跨线程直接写
      WinForms 属性会死锁全进程，v2.0.17 冒烟实测：uvicorn accept 停摆、全线程 0 CPU）。
    安装路径（v2.0.19 修复 frozen 下 SetWindowSubclass 静默失败）：
      1) comctl32.SetWindowSubclass（需 exe 携带 comctl32 v6 manifest——已嵌入）
      2) 失败 → SetWindowLongPtrW(GWLP_WNDPROC) 直接替换 WndProc（不依赖 comctl32 v6）
    两条路径共用同一回调；未接管消息分别经 DefSubclassProc / CallWindowProcW 转发原生链。
    best-effort：两条都失败仅记日志（关闭=退出旧语义，背景色走 GCLP_HBRBACKGROUND 兜底）。"""
    w = _active_window()
    if w is None or sys.platform != "win32":
        return
    try:
        import ctypes
        from ctypes import wintypes

        user32 = ctypes.WinDLL("user32", use_last_error=True)
        h = wintypes.HWND(_handle_int(w))
        WM_CLOSE, WM_SYSCOMMAND, SC_CLOSE = 0x0010, 0x0112, 0xF050
        WMU_BG, WMU_MINSIZE = 0x0400 + 100, 0x0400 + 101
        WMU_KICK_WEBVIEW = 0x0400 + 103  # 唤回后恢复 WebView2 控制器可见性（UI 线程执行）

        hkey = _handle_int(w)

        def _apply_bg(rgb: int):
            """UI 线程回调内：应用 .NET BackColor（异常仅记日志，绝不跨线程 Invoke）。"""
            try:
                wf = _wf_types()
                if wf is None:
                    return
                r, g, b = (rgb >> 16) & 0xFF, (rgb >> 8) & 0xFF, rgb & 0xFF
                i32 = wf.Int32
                form = _active_window().native if _active_window() else None
                if form is None:
                    return
                form.BackColor = wf.Color.FromArgb(i32(r), i32(g), i32(b))
                vals = _SUBCLASS_NET_VALUES.get(hkey)
                if vals is not None and not vals.get("bg_logged"):
                    vals["bg_logged"] = True
                    print(f"[bridge] UI 线程应用 BackColor 完成 rgb=0x{r:02X}{g:02X}{b:02X}")
            except Exception as ex:
                print(f"[bridge] UI 线程应用 BackColor 失败（跳过）：{ex}")

        def _apply_min_size():
            """UI 线程回调内：MinimumSize 归一化——逻辑 960×600 按窗口所在显示器 scale 换算为
            物理像素（v2.0.18：旧版写死 960×600 物理，>100% 缩放下物理最小值 < 逻辑最小值 →
            WinForms 回跳引发拉伸间隙抖动；现按 GetDpiForWindow 等比放大，钳制语义与
            _clamp_window_size 同源；100% 屏 scale=1.0 → 旧行为）。"""
            try:
                vals = _SUBCLASS_NET_VALUES.get(hkey)
                if not vals or vals.get("min_applied"):
                    return
                wf = _wf_types()
                form = _active_window().native if _active_window() else None
                if wf is None or form is None:
                    return
                i32 = wf.Int32
                scale = _window_dpi_scale()
                # v2.2.1：恢复可缩放 —— MinimumSize 恒为最小尺寸 960×600（不再钳成固定尺寸），
                # 与 _clamp_window_size 同源；最大化/还原走 Win32 SetWindowPos 不受 MinimumSize 限制
                base_w, base_h = _WINDOW_MIN_W, _WINDOW_MIN_H
                mw = int(round(base_w * scale))
                mh = int(round(base_h * scale))
                form.MinimumSize = wf.Size(i32(mw), i32(mh))
                vals["min_applied"] = True
                print(f"[bridge] WinForms 属性归一化完成（UI 线程：MinimumSize={mw}×{mh} 物理 = 逻辑 {base_w}×{base_h} @ {scale:g}x）")
            except Exception as ex:
                print(f"[bridge] UI 线程应用 MinimumSize 失败（跳过）：{ex}")

        def _proc(hwnd, msg, wparam, lparam):
            try:
                if msg == WM_CLOSE or (msg == WM_SYSCOMMAND and (wparam & 0xFFF0) == SC_CLOSE):
                    from . import settings_service
                    if settings_service.get_all().get("close_to_tray") and _active_window() is not None:
                        # v2.3.5：独立浮窗不属于主窗体，驻留托盘时要一并收起，避免“已关闭”仍留在桌面
                        try:
                            from . import float_service as _float_svc
                            _float_svc.close_all_async()
                        except Exception as _e:
                            print(f"[bridge] 关闭浮窗失败（忽略）：{_e}")
                        _active_window().minimize()
                        print("[bridge] 系统关窗拦截（Alt+F4/任务栏X）：关闭后进入最小化已开启 → 驻留托盘")
                        return 0
                    # v2.3.5：真正的「关闭退出」也要先收起浮窗。
                    # 否则主窗体销毁时 BrowserView.instances 里还有浮窗 → pywebview 不会退出消息循环，
                    # 进程会挂着只剩浮窗，用户也无法再打开主界面。
                    try:
                        from . import float_service as _float_svc
                        _float_svc.close_all_async()
                    except Exception as _e:
                        print(f"[bridge] 关闭浮窗失败（忽略）：{_e}")
                    # 主窗口真正销毁前释放全部原生浏览器宿主（销毁 WebView2 控件与渲染进程）
                    try:
                        from . import native_browser as _nb_close
                        _nb_close.close_all(timeout=3.0)
                    except Exception as _e:
                        print(f"[bridge] 退出前释放原生浏览器失败（忽略）：{_e}")
                elif msg == WMU_BG:
                    _apply_bg(wparam & 0xFFFFFF)
                    return 0
                elif msg == WMU_MINSIZE:
                    _apply_min_size()
                    return 0
                elif msg == WMU_KICK_WEBVIEW:
                    # v2.3.11：最小化还原后 CoreWebView2Controller.IsVisible 可能停在 false
                    # （页面脚本照常在跑，但浏览器不向窗口合成任何像素 → 整窗空白）
                    _kick_webview_surface()
                    return 0
                elif msg == _HOTKEY_APPLY_MSG:
                    # v2.3.6：在 UI 线程注册全局热键（WM_HOTKEY 也会回到本窗口回调）。
                    # 连续下发只取最新一批；队列为空（重复消息）直接忽略，避免误清空注册表。
                    try:
                        from . import hotkey_service as _hotkey
                        with _PENDING_HOTKEYS_LOCK:
                            batches = list(_PENDING_HOTKEYS)
                            _PENDING_HOTKEYS.clear()
                        if batches:
                            _hotkey.apply(batches[-1], hkey)
                    except Exception as ex:
                        print(f"[bridge] 全局热键注册失败（忽略）：{ex}")
                    return 0
                elif msg == 0x0312:  # WM_HOTKEY
                    try:
                        from . import hotkey_service as _hotkey
                        _hotkey.on_hotkey(int(wparam))
                    except Exception as ex:
                        print(f"[bridge] 全局热键派发失败（忽略）：{ex}")
                    return 0
                elif msg == _WM_WAKE_RELOAD:  # 第二实例请求唤回：首个实例自己重载界面
                    _reload_ui_soon()
                    return 0
            except Exception as ex:
                print(f"[bridge] closing hook 异常，放行：{ex}")
            # 未接管消息 → 按实际安装路径转发原生链（v2.0.19）
            fwd = _SUBCLASS_FORWARD.get(_hwnd_key(hwnd))
            if fwd is not None:
                if fwd[0] == "wndproc":
                    return fwd[1].CallWindowProcW(fwd[2], hwnd, msg, wparam, lparam)
                return fwd[1].DefSubclassProc(hwnd, msg, wparam, lparam)
            return 0

        proc_ref = ctypes.WINFUNCTYPE(ctypes.c_ssize_t, wintypes.HWND, wintypes.UINT,
                                      wintypes.WPARAM, wintypes.LPARAM)(_proc)
        method = ""

        # 路径 1：comctl32.SetWindowSubclass（v2.0.17 原方案）
        try:
            comctl32 = ctypes.WinDLL("comctl32", use_last_error=True)

            # SetWindowSubclass 前置（Vista+ ICC_CLASSINIT；需 comctl32 v6 manifest）
            class _INITCOMMONCONTROLSEX(ctypes.Structure):
                _fields_ = [("dwSize", ctypes.c_uint32), ("dwICC", ctypes.c_uint32)]

            icc = _INITCOMMONCONTROLSEX()
            icc.dwSize = ctypes.sizeof(_INITCOMMONCONTROLSEX)
            icc.dwICC = 0x0080
            comctl32.InitCommonControlsEx(ctypes.byref(icc))
            comctl32.DefSubclassProc.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
            comctl32.DefSubclassProc.restype = ctypes.c_ssize_t
            comctl32.SetWindowSubclass.argtypes = [wintypes.HWND, ctypes.c_void_p, ctypes.c_size_t, ctypes.c_uint32]
            comctl32.SetWindowSubclass.restype = ctypes.c_int
            if comctl32.SetWindowSubclass(h, proc_ref, 1, 0):
                _SUBCLASS_FORWARD[hkey] = ("comctl32", comctl32)
                method = "comctl32.SetWindowSubclass"
            else:
                print(f"[bridge] SetWindowSubclass 返回 0（err={ctypes.get_last_error()}），改走 GWLP_WNDPROC 兜底")
        except Exception as ex:
            print(f"[bridge] SetWindowSubclass 不可用（{ex}），改走 GWLP_WNDPROC 兜底")

        # 路径 2：SetWindowLongPtrW(GWLP_WNDPROC) —— 不依赖 comctl32 v6，frozen 环境可用
        if not method:
            try:
                GWLP_WNDPROC = -4
                set_wndproc = getattr(user32, "SetWindowLongPtrW", None) or user32.SetWindowLongW
                set_wndproc.argtypes = [wintypes.HWND, ctypes.c_int, ctypes.c_ssize_t]
                set_wndproc.restype = ctypes.c_ssize_t
                proc_ptr = ctypes.cast(proc_ref, ctypes.c_void_p).value
                original = set_wndproc(h, GWLP_WNDPROC, ctypes.c_ssize_t(proc_ptr))
                if not original:
                    raise RuntimeError(f"SetWindowLongPtrW 失败 err={ctypes.get_last_error()}")
                user32.CallWindowProcW.argtypes = [ctypes.c_ssize_t, wintypes.HWND, wintypes.UINT,
                                                   wintypes.WPARAM, wintypes.LPARAM]
                user32.CallWindowProcW.restype = ctypes.c_ssize_t
                _ORIGINAL_WNDPROC[hkey] = int(original)
                _SUBCLASS_FORWARD[hkey] = ("wndproc", user32, int(original))
                method = "SetWindowLongPtrW(GWLP_WNDPROC)"
            except Exception as ex:
                print(f"[bridge] GWLP_WNDPROC 兜底安装失败：{ex}")

        if not method:
            print("[bridge] 窗口消息钩子两条路径均失败（关闭=退出旧语义；背景色走 GCLP_HBRBACKGROUND 兜底）")
            return

        _SUBCLASS_PROCS[hkey] = proc_ref  # 持引用（防 GC 回收后回调野指针）
        _SUBCLASS_NET_VALUES[hkey] = {"min_applied": False, "bg_logged": False}
        print(f"[bridge] 窗口消息钩子安装成功（{method}；关闭/背景色/MinimumSize 均生效）")
    except Exception as e:
        print(f"[bridge] 窗口消息钩子安装失败（关闭=退出 旧语义保持）：{e}")


def _colorref(rgb: int) -> int:
    """0xRRGGBB → Win32 COLORREF 0x00BBGGRR（低字节在前）；纯函数可测。"""
    r, g, b = (rgb >> 16) & 0xFF, (rgb >> 8) & 0xFF, rgb & 0xFF
    return r | (g << 8) | (b << 16)


def _apply_class_background(hwnd: int, rgb: int) -> dict:
    """v2.0.19：GCLP_HBRBACKGROUND 兜底——直接改窗口类背景画刷（Win32 层，跨线程安全），
    即使消息钩子完全装不上，WebView2 渲染间隙露出的条带也是主题同色而非白底。"""
    if sys.platform != "win32":
        return {"ok": False, "error": "win32 only"}
    try:
        import ctypes
        from ctypes import wintypes
        user32, gdi32 = ctypes.windll.user32, ctypes.windll.gdi32
        GCLP_HBRBACKGROUND = -10
        r, g, b = (rgb >> 16) & 0xFF, (rgb >> 8) & 0xFF, rgb & 0xFF
        colorref = _colorref(int(rgb))
        gdi32.CreateSolidColorBrush.argtypes = [wintypes.DWORD]
        gdi32.CreateSolidColorBrush.restype = ctypes.c_void_p
        brush = gdi32.CreateSolidColorBrush(colorref)
        if not brush:
            return {"ok": False, "error": "CreateSolidColorBrush failed"}
        # 旧 brush 泄漏量有界：仅在主题切换时新建（浅/深两个），进程退出系统回收
        user32.SetClassLongPtrW.argtypes = [wintypes.HWND, ctypes.c_int, ctypes.c_ssize_t]
        user32.SetClassLongPtrW.restype = ctypes.c_ulonglong
        user32.SetClassLongPtrW(wintypes.HWND(int(hwnd)), GCLP_HBRBACKGROUND, ctypes.c_ssize_t(brush))
        user32.InvalidateRect.argtypes = [wintypes.HWND, ctypes.c_void_p, wintypes.BOOL]
        user32.InvalidateRect(wintypes.HWND(int(hwnd)), None, True)  # 擦除背景 → 用新 brush 重画
        return {"ok": True, "rgb": [r, g, b], "applied": "class-brush"}
    except Exception as e:
        return {"ok": False, "error": str(e)}


def _post_winforms_normalize(w) -> None:
    """v2.0.17/19：向子类（UI 线程）投递归一化消息：默认主题背景色 + MinimumSize 960×600 物理。
    v2.0.19：子类未安装时不再跳过背景色——改走 GCLP_HBRBACKGROUND 兜底（露底同色）。"""
    h = _handle_int(w)
    if h not in _SUBCLASS_PROCS:
        print("[bridge] 子类未安装，背景色走 GCLP_HBRBACKGROUND 兜底（MinimumSize 跳过）")
        _apply_class_background(h, 0x1E1F24)  # 默认主题 dark bg
        return
    import ctypes
    from ctypes import wintypes
    user32 = ctypes.windll.user32
    user32.PostMessageW(wintypes.HWND(h), 0x0400 + 100, 0x1E1F24, 0)  # 默认主题 dark bg
    user32.PostMessageW(wintypes.HWND(h), 0x0400 + 101, 0, 0)


def set_window_background(r, g, b) -> dict:
    """v2.0.17/19：web 端主题解析后同步窗体背景色。
    钩子已装 → worker 线程只 PostMessage，.NET 属性写由 UI 线程回调执行（跨线程直写死锁）；
    钩子未装 → GCLP_HBRBACKGROUND 兜底（Win32 层改类背景刷，跨线程安全）。"""
    w = _active_window()
    if w is None:
        return {"ok": False, "error": "window unavailable"}
    if not (0 <= int(r) <= 255 and 0 <= int(g) <= 255 and 0 <= int(b) <= 255):
        return {"ok": False, "error": "rgb out of range"}
    h = _handle_int(w)
    if h not in _SUBCLASS_PROCS:
        return _apply_class_background(h, (int(r) << 16) | (int(g) << 8) | int(b))
    import ctypes
    from ctypes import wintypes
    user32 = ctypes.windll.user32
    user32.PostMessageW(wintypes.HWND(h), 0x0400 + 100,
                         (int(r) << 16) | (int(g) << 8) | int(b), 0)
    return {"ok": True, "rgb": [int(r), int(g), int(b)], "applied": "async(ui-thread)"}


def _repaint_window(h) -> None:
    """WebView2 在「最小化 / 隐藏 → 重新显示」后偶发白屏：请求整窗（含子窗口）重绘。

    不改窗口几何，避免破坏最大化状态；显示后延迟再补一次，覆盖 WebView2 恢复首帧较慢的情况。"""
    if sys.platform != "win32":
        return
    try:
        import ctypes
        user32 = ctypes.windll.user32
        RDW = 0x0001 | 0x0004 | 0x0080 | 0x0100 | 0x0400  # INVALIDATE|ERASE|ALLCHILDREN|UPDATENOW|FRAME
        SWP = 0x0001 | 0x0002 | 0x0004 | 0x0010 | 0x0020  # NOSIZE|NOMOVE|NOZORDER|NOACTIVATE|FRAMECHANGED
        user32.RedrawWindow(h, None, None, RDW)
        user32.SetWindowPos(h, 0, 0, 0, 0, 0, SWP)
    except Exception:
        pass


#: 第二实例请求「唤回 + 重载界面」的自定义窗口消息（WM_APP + 0x51）
_WM_WAKE_RELOAD = 0x8000 + 0x51
_WAKE_FIX_LOCK = threading.Lock()
_LAST_WAKE_FIX = 0.0


def _kick_webview_surface() -> None:
    """（必须在 UI 线程调用）恢复 WebView2 的渲染表面。

    最小化还原后 CoreWebView2Controller.IsVisible 会停在 false：页面脚本、DOM、
    requestAnimationFrame 全部照常工作，但浏览器不向窗口合成任何像素，用户看到的是
    窗体底色或纯白。纯重绘 / 伪造 WM_SIZE / JS reload 都改不了这个状态；让 WebView2
    控件重新走一次 Visible=false→true，控件内部会把控制器 IsVisible 置回 true。"""
    if sys.platform != "win32":
        return
    try:
        w = _active_window()
        form = getattr(w, "native", None) if w is not None else None
        web = getattr(form, "webview", None) if form is not None else None
        if web is None:
            return
        web.Visible = False
        web.Visible = True
        try:
            web.Invalidate()
        except Exception:
            pass
        print("[bridge] WebView2 渲染表面已重启（控件 Visible=false→true）")
    except Exception as ex:
        print(f"[bridge] WebView2 渲染表面重启失败（忽略）：{ex}")


def _post_webview_kick(h) -> None:
    """把「恢复 WebView2 渲染表面」投递到 UI 线程（WinForms 属性不能跨线程写）。"""
    try:
        import ctypes
        from ctypes import wintypes as _wt
        ctypes.windll.user32.PostMessageW(_wt.HWND(h), 0x0400 + 103, 0, 0)
    except Exception:
        pass


def _reload_ui_soon(delay: float = 0.15) -> None:
    """最小化 / 隐藏 → 重新显示后修复 WebView2 空白。

    根因（实测）：窗口最小化再还原后，CoreWebView2Controller.IsVisible 会停在 false。
    此时 evaluate_js 正常、DOM 挂载正常、requestAnimationFrame 也照常回调，但窗口上
    一个像素都不合成（只剩窗体底色 / 纯白）——所以「检查 DOM / JS reload」救不回来。

    做法：把恢复任务 PostMessage 到 UI 线程，关闭再打开控制器 IsVisible 并重写 Bounds，
    随后整窗重绘 + 伪造 WM_SIZE；稍后再补一次，覆盖首帧较慢的机器。
    冷却 2s，避免热键连按反复触发。"""
    global _LAST_WAKE_FIX
    now = time.monotonic()
    with _WAKE_FIX_LOCK:
        if now - _LAST_WAKE_FIX < 2.0:
            return
        _LAST_WAKE_FIX = now

    def _do() -> None:
        time.sleep(delay)
        w = _active_window()
        if w is None:
            return
        h = _handle_int(w)
        _post_webview_kick(h)
        _repaint_window(h)
        _send_wm_size(h)
        time.sleep(0.35)
        _post_webview_kick(h)
        _repaint_window(h)

    threading.Thread(target=_do, daemon=True).start()


def _send_wm_size(h) -> None:
    """伪造一次尺寸不变的 WM_SIZE：让 WinForms/WebView2 重新走一遍布局。"""
    try:
        import ctypes
        from ctypes import wintypes as _wt
        user32 = ctypes.windll.user32
        rc = _wt.RECT()
        user32.GetClientRect(_wt.HWND(h), ctypes.byref(rc))
        cw, ch = rc.right - rc.left, rc.bottom - rc.top
        user32.SendMessageW(_wt.HWND(h), 0x0005, 0, (ch << 16) | (cw & 0xFFFF))  # WM_SIZE
    except Exception:
        pass


def _restore_window() -> bool:
    """v2.0.15 托盘「打开…」菜单项：已有窗口 → 还原显示并前置（最小化驻留态唤回）；
    无窗口（服务形态）→ 返回 False，托盘退回 webbrowser 打开浏览器页（旧行为）。"""
    w = _active_window()
    if w is None:
        return False
    try:
        if sys.platform == "win32":
            import ctypes
            user32 = ctypes.windll.user32
            h = _handle_int(w)
            was_iconic = bool(user32.IsIconic(h))
            user32.ShowWindow(h, 9)  # SW_RESTORE
            user32.SetForegroundWindow(h)
            print(f"[bridge] 窗口唤回（iconic={was_iconic}）→ 重绘 + 白板自愈检查")
            try:
                w.show()  # 同步 WinForms 可见性，通知 WebView2 恢复渲染
            except Exception:
                pass
            _repaint_window(h)
            threading.Timer(0.08, lambda: _repaint_window(h)).start()
            _reload_ui_soon()  # 白屏自愈：重启 WebView2 渲染表面 + 重绘 + WM_SIZE
        else:
            w.restore()
        return True
    except Exception as e:
        print(f"[bridge] 窗口唤回失败：{e}")
        return False


def _wf_types():
    """v2.0.17：pywebview winforms 后端的 .NET 类型对象（Color/Size/Int32/Control）。
    统一从此处取（不写 `from System... import`——frozen 环境 pythonnet 导入钩子可能未激活）；
    不可用（非 win32/未建窗）→ None。"""
    try:
        import webview.platforms.winforms as _wf
        return _wf
    except Exception:
        return None


def _install_window_hooks_once() -> None:
    """v2.0.17：后台轮询等 pywebview 构建完窗体（w.native 非空——它在 webview.start() 建
    Form 时才赋值，create_window 后立刻装钩子会拿到 None）→ 安装 Closing 钩子 + WinForms
    属性归一化。超时 30s 放弃（退回旧语义，不影响窗口本体）。"""
    import time

    def _worker() -> None:
        for _ in range(60):
            w = _active_window()
            if w is not None and getattr(w, "native", None) is not None:
                _install_closing_hook()
                _post_winforms_normalize(w)  # 钩子成功才投递；失败则保持现状（不劣于无归一化）
                # v3.2.9：窗口铺满屏幕模式 → Win11 窗口圆角关闭（DWM 直角）
                if _window_fullscreen_enabled():
                    try:
                        _apply_dwm_corner_preference(_handle_int(w), rounded=False)
                        print("[bridge] 窗口铺满屏幕模式：已关闭 Win11 窗口圆角（直角）")
                    except Exception as ex:
                        print(f"[bridge] 窗口圆角关闭失败（保持系统默认圆角）：{ex}")
                return
            time.sleep(0.5)
        print("[bridge] 窗体 native 未就绪（放弃 关闭钩子/WinForms 归一化，行为退回旧语义）")

    _threading.Thread(target=_worker, daemon=True, name="win-hooks").start()


def resolve_close_action(close_to_tray: bool, has_window: bool) -> str:
    """关闭（app.quit / Alt+F4）动作判定（v2.0.15「关闭后进入最小化」；纯函数可测）：
    开启且窗口存在 → minimize（驻留托盘）；否则 quit（退出全进程，旧语义）。"""
    return "minimize" if (close_to_tray and has_window) else "quit"


def quit_app() -> dict:
    """关闭应用程序（web 顶栏 X；Alt+F4 经 Closing 钩子走同一判定）。
    v2.0.15：「关闭后进入最小化」开启且窗口存在 → 最小化驻留托盘（可经托盘菜单唤回）；
    否则终止全进程（与托盘「退出 Daybreak Deck」同语义；daemon 线程随进程消失）。"""
    from . import settings_service
    w = _active_window()
    try:
        close_to_tray = bool(settings_service.get_all().get("close_to_tray"))
    except Exception:
        close_to_tray = False
    if resolve_close_action(close_to_tray, w is not None) == "minimize":
        try:
            # v2.3.4：驻留托盘前收起独立浮窗（它们不随主窗体最小化）
            try:
                from . import float_service as _float_svc
                _float_svc.close_all_async()
            except Exception as _e:
                print(f"[bridge] 关闭浮窗失败（忽略）：{_e}")
            w.minimize()
            print("[bridge] 关闭→最小化（驻留托盘；托盘菜单可重新打开）")
            return {"ok": True, "minimized": True, "quit": False}
        except Exception as e:
            print(f"[bridge] 最小化失败，退回退出进程：{e}")
    print("[bridge] app.quit requested; exiting process")
    try:
        from . import native_browser as _nb_quit
        _nb_quit.close_all(timeout=3.0)
    except Exception as _e:
        print(f"[bridge] 退出前释放原生浏览器失败（忽略）：{_e}")
    os._exit(0)


# ---- v2.1.1：单实例守卫 / WebView2 持久化缓存 ----
_SINGLE_INSTANCE_MUTEX = None  # 持引用：进程存活期间互斥量必须保持打开
_SINGLE_INSTANCE_NAME = "Local\\DaybreakDeck.SingleInstance"  # Local\ = 每登录会话一个（单测可替换）


def _wake_existing_window() -> bool:
    """唤回已运行实例的窗口（还原最小化 + 置前）；找不到窗口返回 False。
    窗口标题与 create_window 同源（「Daybreak Deck」）。"""
    if sys.platform != "win32":
        return False
    try:
        import ctypes
        from ctypes import wintypes
        user32 = ctypes.WinDLL("user32", use_last_error=True)
        user32.FindWindowW.argtypes = [wintypes.LPCWSTR, wintypes.LPCWSTR]
        user32.FindWindowW.restype = wintypes.HWND
        hwnd = user32.FindWindowW(None, "Daybreak Deck")
        if not hwnd:
            return False
        was_hidden = bool(user32.IsIconic(hwnd)) or not bool(user32.IsWindowVisible(hwnd))
        user32.ShowWindow(wintypes.HWND(hwnd), 9)  # SW_RESTORE
        user32.SetForegroundWindow(wintypes.HWND(hwnd))
        if was_hidden:
            _repaint_window(hwnd)
            # 唤起首个实例自己重载界面（跨进程无法调用 pywebview / evaluate_js）
            user32.PostMessageW(wintypes.HWND(hwnd), _WM_WAKE_RELOAD, 0, 0)
        return True
    except Exception as e:
        print(f"[bridge] 唤回已有窗口失败：{e}")
        return False


def _acquire_single_instance() -> bool:
    """命名互斥量单实例守卫（Local\\ 命名空间 = 每登录会话一个）。
    True = 本进程唯一，继续启动；False = 已有实例在跑（已尽力唤回其窗口），调用方应退出。
    非 Windows / 任何异常一律返回 True —— 守卫自身出问题绝不能把用户挡在门外。"""
    global _SINGLE_INSTANCE_MUTEX
    if sys.platform != "win32":
        return True
    try:
        import ctypes
        from ctypes import wintypes
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.CreateMutexW.argtypes = [ctypes.c_void_p, wintypes.BOOL, wintypes.LPCWSTR]
        kernel32.CreateMutexW.restype = wintypes.HANDLE
        h = kernel32.CreateMutexW(None, True, _SINGLE_INSTANCE_NAME)
        if not h:
            return True
        if ctypes.get_last_error() == 183:  # ERROR_ALREADY_EXISTS
            _wake_existing_window()
            return False
        _SINGLE_INSTANCE_MUTEX = h
        return True
    except Exception as e:
        print(f"[bridge] 单实例检查跳过（{e}）→ 按常规启动")
        return True


def _webview_storage_path() -> "str | None":
    """v2.1.1：WebView2 持久化 profile 目录。

    pywebview 默认 private_mode=True → cache_dir 取 tempfile 随机目录，每次冷启动都重建
    JS 编译/GPU 缓存（实测 WebView2 初始化 ~1.2s）。持久化目录可复用缓存缩短该段。
    目录带应用版本后缀：升级后自动换新 profile，避免旧 index.html 被缓存导致界面不更新；
    旧版本目录 best-effort 清理。
    返回 None = 目录不可用（只读安装位置等）→ 调用方退回私有模式，行为与旧版一致。
    """
    try:
        import shutil
        if getattr(sys, "frozen", False):
            base = Path(sys.executable).resolve().parent / "data"
        else:
            from .menu_service import project_root as _pr
            base = Path(_pr()) / "data"
        name = f"webview2-{APP_VERSION}"
        target = base / name
        target.mkdir(parents=True, exist_ok=True)
        for old in base.glob("webview2-*"):
            if old.is_dir() and old.name != name:
                shutil.rmtree(old, ignore_errors=True)
        return str(target)
    except Exception as e:
        print(f"[bridge] WebView2 持久化目录不可用（{e}）→ 退回私有模式")
        return None


def _init_service_host() -> str:
    """首启监听地址：尊重既有 network_share 设置（True→0.0.0.0，否则 127.0.0.1）。
    读设置失败按本地回退，绝不阻断启动。"""
    try:
        from . import settings_service as _ss
        return "0.0.0.0" if _ss.get_all().get("network_share") else "127.0.0.1"
    except Exception:
        return "127.0.0.1"


def run_windowed(port: Optional[int] = None) -> None:
    """打包窗口模式（方案 A）：主线程跑 pywebview 原生窗口（Windows=WebView2 / macOS=WKWebView /
    Linux=WebKitGTK），加载同源桥接 UI；uvicorn / 托盘均为 daemon 后台线程。
    v2.0.8 起无边框（frameless）：原生标题栏移除，窗口操作（移动/最大化/拉伸/关闭）由 web 顶栏驱动。

    - 关闭窗口 → 退出全进程（与托盘「退出 Daybreak Deck」同语义；想服务常驻请用 --service）
    - 窗口引擎不可用（无 WebView2 / 无显示环境等）→ 降级「服务 + 默认浏览器」并保持进程存活
    """
    global _current_port, _WINDOWED_UI, _FIXED_WINDOW_SIZE
    import threading as _threading

    from .menu_service import project_root as _project_root

    _perf("windowed.entry")
    # v2.1.1：单实例守卫——必须在起 uvicorn / 托盘之前判定（避免第二个实例抢端口、
    # 多出托盘图标；也省掉重复启动的整段开销）。唤回成功即退出本进程。
    if not _acquire_single_instance():
        print("[bridge] 检测到已运行实例 → 已唤回其窗口，本进程退出（单实例守卫）")
        os._exit(0)
    port = port or find_free_port()
    _current_port = port
    # v2.1.4：内置 stdlib HTTP 服务（无 uvicorn）；start_bridge 内部含 5s 就绪探测
    # v3.1.28：尊重既有 network_share 设置决定首启监听地址（0.0.0.0 / 127.0.0.1）
    _init_host = _init_service_host()
    start_bridge(port, host=_init_host)
    url = f"http://127.0.0.1:{port}/"
    _perf("windowed.bridge_ready")
    print(f"[bridge] listening on {_init_host}:{port} (windowed)")
    print(f"[bridge] token: {_token_mod.get_token()}")

    _pr = _project_root()
    _WINDOWED_UI = True  # app.env → web 端渲染 关闭X/最大化/拖移/拉伸 控件
    start_tray(port, root=_pr, restore_fn=_restore_window)  # v2.0.15：托盘「打开…」优先唤回窗口

    try:
        import webview
        _perf("windowed.before_window")  # 距 uvicorn ready 的间隔 ≈ build_app + 托盘线程化后的准备开销
        # v2.0.20：固定尺寸 = 主屏工作区 80%（居中）；resizable=False 去掉 WS_THICKFRAME，
        # 系统层面也无法拖边拉伸，仅保留 最大化/还原（后端几何驱动，见 toggle_maximize）。
        # v2.2.1：恢复可缩放 —— resizable=True + min_size=(最小宽高)。
        #   无边框（frameless）下 Windows 不画原生缩放边框，缩放手柄由前端自绘（8 向）
        #   并通过 window.set_rect 流驱动 SetWindowPos；后端 min_size 只作最后一道防线。
        fx, fy, fw, fh = _fixed_window_geometry()
        _FIXED_WINDOW_SIZE = (fw, fh)
        _mode_desc = "主屏工作区铺满（不盖任务栏）" if _window_fullscreen_enabled() else "主屏工作区 80% 居中"
        print(f"[bridge] 初始窗口 {fw}×{fh} @({fx},{fy})（{_mode_desc}；可拖边/拖角拉伸，最小 {_WINDOW_MIN_W}×{_WINDOW_MIN_H}）")
        # v2.1.4 关键修复（用户反馈「点界面空白处滑动就把整个窗口带走」）：
        #   pywebview 在 edgechromium + frameless 下 easy_drag 默认 True，会往页面注入
        #   `window.addEventListener('mousedown', onMouseDown)`（见 webview/js/customize.js）——
        #   任意位置按下鼠标即进入拖窗，且它的 mousemove 监听在 mouseup 丢失时同样残留。
        #   这与「顶栏驱动移动窗口」的设计冲突，也直接毁掉内容区（笔记/长文）的鼠标框选。
        #   → easy_drag=False：只保留 AppShell 顶栏自研拖拽（v2.1.2 已加固幂等拆除）。
        # text_select：pywebview 默认 False 会注入全局 `user-select:none`，输入框外一律无法选中
        #   → 改为 True，改由 CSS 对按钮/顶栏等 UI 局部禁用（AppShell.css 已有）。
        webview.create_window("Daybreak Deck", url, x=fx, y=fy, width=fw, height=fh,
                              resizable=True, min_size=(_WINDOW_MIN_W, _WINDOW_MIN_H), frameless=True,
                              easy_drag=False, text_select=True)
        _perf("windowed.window_created")
        _install_window_hooks_once()  # v2.0.17：后台等窗体就绪 → Alt+F4 钩子 + WinForms 属性归一化
        # v2.1.1：持久化 WebView2 profile（复用 JS/GPU 缓存）；目录不可用时退回私有模式
        _storage = _webview_storage_path()
        if _storage:
            print(f"[bridge] WebView2 持久化缓存: {_storage}")
        webview.start(private_mode=not _storage, storage_path=_storage)  # 阻塞：主线程消息循环
    except Exception as e:
        print(f"[bridge] 窗口模式不可用（{type(e).__name__}: {e}）；降级服务模式，用默认浏览器打开界面")
        _fallback_browser(port, url)
        _threading.Event().wait()  # 服务模式：保持进程存活（uvicorn/托盘为 daemon 线程）
        return

    # 窗口关闭 → 退出全进程（与托盘「退出」同语义；「关闭后进入最小化」开启时 X/Alt+F4 走
    # 最小化不会到这里；到这里说明窗口被系统销毁且钩子未生效 → 提示常驻服务形态）
    print("[bridge] 窗口已关闭，退出进程（想服务常驻请用 --service 参数启动；或开启 通用设置→关闭后进入最小化）")
    try:
        from . import native_browser as _nb_end
        _nb_end.close_all(timeout=1.0)
    except Exception:
        pass
    os._exit(0)


# ======================================================================

def _fallback_browser(port: int, url: str) -> None:
    """窗口/桥接不可用时的兜底：0.5s 后开默认浏览器。"""
    import webbrowser
    import threading as _threading
    try:
        _threading.Timer(0.5, lambda: webbrowser.open(url)).start()
    except Exception:
        pass


def main() -> None:
    """python -m bridge.main —— 直接启动（前台）。
    线程模型：uvicorn 后台线程 + 托盘 daemon 线程。
    打包态默认走窗口模式（run_windowed）；--service / 开发态走本路径。"""
    global _current_port
    import threading as _threading

    from .menu_service import project_root as _project_root

    if pick_mode(sys.argv[1:]) == "windowed":
        run_windowed()
        return

    port = find_free_port()
    _current_port = port
    _perf("service.entry")
    if not getattr(sys, "frozen", False):
        # 开发态：日志输出到 stderr（bridge 诊断；frozen 态由 run_bootstrap 统一落盘）
        logging.basicConfig(level=logging.INFO,
                            format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    start_bridge(port, host=_init_service_host())  # v2.1.4：stdlib HTTP + SSE（无 uvicorn）
    _perf("service.bridge_ready")
    print(f"[bridge] token: {_token_mod.get_token()}")
    print(f"[bridge] 界面地址 http://127.0.0.1:{port}/ （托盘「打开首页」/ 浏览器手动访问亦可）")

    # 打包版（frozen）启动后自动打开浏览器界面；开发态不弹，避免打扰
    if getattr(sys, "frozen", False):
        import webbrowser as _webbrowser

        def _auto_open() -> None:
            try:
                _webbrowser.open(f"http://127.0.0.1:{port}/")
            except Exception as e:  # headless / 无默认浏览器等
                print(f"[bridge] 自动打开浏览器失败（请手动访问 http://127.0.0.1:{port}/）: {e}")

        _threading.Timer(1.2, _auto_open).start()

    # 服务形态：托盘 + 保活（uvicorn/托盘为 daemon 线程，主线程阻塞等待）
    start_tray(port, root=_project_root())
    _threading.Event().wait()


if __name__ == "__main__":
    main()
