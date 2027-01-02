"""Agent 节点 service：模型多轮调用工具（插件 / 浏览器 / MCP / 知识检索 / 内置命令与文件）。

节点 data 契约：
  prompt / system_prompt / model / base_url / api_key / temperature / max_tokens /
  max_input_tokens / reasoning_effort / max_steps / timeout / tools / tool_params /
  knowledge / skills / workspace / subagent_params
  tool_params 为节点级插件工具参数：{"plugin:<id>:<tool>": {字段: 值}}，
  只对当前节点生效，优先于插件级默认配置。
  subagent_params 为节点级子 Agent 覆盖：{子Agent ID: {model / base_url /
  api_key / temperature / max_tokens / max_steps / timeout / prompt_append}}，
  空值表示沿用全局子 Agent 或主 Agent 配置。

工具白名单 tools 的取值：
  - builtin:<run_command|read_file|write_file|list_files|http_request>
  - plugin:<plugin_id>:<tool>
  - browser:<browser_name>
  - mcp:<server_id>:<tool>
  - subagent:<subagent_id>
  - canvas:<name>（画布工具族，需 data.canvas_session 提供画布会话上下文；
    仅画布 Agent 语境使用，通配 canvas:* 展开为全部画布工具）
  knowledge 为本地知识来源路径数组；非空时自动暴露 knowledge_search 工具。
  knowledge_bases 为知识库 ID 数组；非空时同样挂载为知识来源，且其中本地
  可写知识库会自动暴露 knowledge_write 工具（外部引用知识库只读）。
  skills 为本地 Skill ID 数组；系统提示词只注入技能概要，正文由 Agent 通过
  skill_load 工具按需加载（不执行脚本）。
  workspace 为节点工作区目录；留空时使用 data/workspaces/<workflow_id>/<node_id>。
  内置文件工具限制在项目根目录内，命令工具默认以项目根为工作目录。

节点输出：
  {content, steps, usage, truncated, model, warnings}
  warnings 记录 MCP 服务不可用等非致命问题。

执行循环：
  1. 初始 messages = system（可选）+ user(prompt)；
  2. 每轮调用 chat_fn（默认 llm_service.chat_completion），记录 model 步骤；
  3. 模型返回 tool_calls 时逐个执行，把 {"role": "tool", ...} 追加到 messages；
  4. 无 tool_calls 或达到 max_steps 时结束。

工具错误不直接失败：记录 error 步骤，并把错误文本作为 observation 返回模型。
"""
from __future__ import annotations

import base64
import hashlib
import ipaddress
import json
import os
import re
import socket
import subprocess
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from enum import Enum
from html.parser import HTMLParser
from pathlib import Path
from typing import Any

from . import (browser_automation, knowledge_service, llm_service, mcp_client,
               otel_tracing, plugin_service, skill_service, subagent_service,
               workflow_service, memory_service)
from .agent_state_machine import (END, CompiledGraph, StateGraph,
                                  StateLoopError)

_MAX_STEPS_DEFAULT = 20
_MAX_SUBAGENT_DEPTH = 3
_DEFAULT_TOTAL_TIMEOUT = 60.0
_DEFAULT_TEMPERATURE = 0.7
_MAX_SKILL_CHARS = 32 * 1024
_DEFAULT_MAX_TOKENS = 65536
_DEFAULT_MAX_INPUT_TOKENS = 456704
_TOOL_RESULT_LIMIT = 12000
_TOOL_NAME_LIMIT = 64
_COMMAND_OUTPUT_LIMIT = 8000
_READ_FILE_LIMIT = 10000
_WRITE_FILE_LIMIT = 2 * 1024 * 1024
_LIST_FILES_LIMIT = 200
_TOOL_NAME_RE = re.compile(r"[^A-Za-z0-9_-]")
_SAFE_SEGMENT_RE = re.compile(r"[^A-Za-z0-9_-]")
_SAFE_FILENAME_RE = re.compile(r"[^A-Za-z0-9._-]")
_HTTP_TIMEOUT_DEFAULT = 300.0
_HTTP_TIMEOUT_MAX = 300.0
# 浏览器工具超时（分级）：
# - 重操作（browser_screenshot / browser_open 首屏加载 + CDP 截图）：固定上限 300s，
#   忽略模型传入值，避免整页截图 / 慢首屏被 120s 卡死；
# - 轻量 / 探测类（wait / click / input / extract / js / pick）：默认 30s，模型可显式
#   加大到 120s，失败更快、更早进入「截图观察 → 换策略」循环。
_BROWSER_HEAVY_TIMEOUT_MAX = 300.0
_BROWSER_TOOL_TIMEOUT_DEFAULT = 30.0
_BROWSER_TOOL_TIMEOUT_MAX = 120.0
# browser_wait 并入轻量类：默认 / 上限与 _BROWSER_TOOL_TIMEOUT_* 对齐（保留旧名兼容引用）
_BROWSER_WAIT_TIMEOUT_DEFAULT = _BROWSER_TOOL_TIMEOUT_DEFAULT
_BROWSER_WAIT_TIMEOUT_MAX = _BROWSER_TOOL_TIMEOUT_MAX
# 子 Agent 单次执行超时上限：避免一次调用占满父级全部预算（如 50 分钟空转）
_SUBAGENT_TIMEOUT_MAX = 600.0
_HTTP_MAX_BYTES = 1024 * 1024
_HTTP_MAX_REDIRECTS = 3
# HTML 抽取：跳过无正文价值的标签；块级标签插入换行以保留段落结构
_HTML_SKIP_TAGS = frozenset(
    {"script", "style", "noscript", "template", "svg", "iframe", "head"})
_HTML_BLOCK_TAGS = frozenset({
    "address", "article", "aside", "blockquote", "br", "div", "dd", "dl",
    "dt", "fieldset", "figcaption", "figure", "footer", "form",
    "h1", "h2", "h3", "h4", "h5", "h6", "header", "hr", "li", "main",
    "nav", "ol", "p", "pre", "section", "table", "tbody", "td", "tfoot",
    "th", "thead", "tr", "ul"})
_HTTP_BLOCKED_HOSTS = {"localhost", "metadata.google.internal"}
_HTTP_BLOCKED_SUFFIXES = (".localhost", ".local", ".internal", ".home.arpa")
_HTTP_TEXT_TYPES = (
    "application/json", "application/xml", "application/javascript",
    "application/x-ndjson", "application/x-www-form-urlencoded",
)


class AgentError(Exception):
    """Agent 节点错误：code 供上层转成 WorkflowError。"""

    def __init__(self, code: str, message: str = ""):
        self.code = code
        self.message = message
        super().__init__(f"{code}: {message}")


# ============================ 模型调用瞬态重试 ============================

# 瞬态 LLM 错误（网络断连 / 流挂起 / 限流 / 上游 5xx）自动指数退避重试；
# 非瞬态（鉴权 401 / 参数 400 / 模型不存在 404 / 配置错）立即失败，避免空转。
_LLM_TRANSIENT_CODES = {"LLM_NETWORK_ERROR", "LLM_STREAM_IDLE_TIMEOUT"}
_LLM_TRANSIENT_STATUS = {408, 429}
_LLM_RETRY_MAX = 3
_LLM_RETRY_WAITS = (1.0, 2.0, 4.0)
# 重试前剩余预算不足「等待 + 一次模型调用」的下限（秒），不足则直接失败
_LLM_RETRY_MIN_REMAINING = 30.0


def _is_transient_llm_error(e) -> bool:
    """判定 LLMError 是否属于可重试的瞬态错误（瞬态代码，或 HTTP 408/429/5xx）。"""
    code = str(getattr(e, "code", "") or "")
    if code in _LLM_TRANSIENT_CODES:
        return True
    if code == "LLM_HTTP_ERROR":
        status = getattr(e, "http_status", None)
        if status in _LLM_TRANSIENT_STATUS:
            return True
        if isinstance(status, int) and 500 <= status <= 599:
            return True
    return False


# ============================ 断点续跑（message 级检查点） ============================

class _NotifyingList(list):
    """messages 列表子类：append / insert 后回调 message_hook，供上层增量落盘。

    系统消息也会回调，由调用方按 role 过滤；hook 抛错不影响 Agent 主流程。"""

    def __init__(self, hook=None):
        super().__init__()
        self._hook = hook

    def _notify(self, msg) -> None:
        if self._hook is not None:
            try:
                self._hook(msg)
            except Exception:  # noqa: BLE001 —— 落盘回调绝不影响 Agent 执行
                pass

    def append(self, msg):
        super().append(msg)
        self._notify(msg)

    def insert(self, index, msg):
        super().insert(index, msg)
        self._notify(msg)


def _repair_resume_tail(messages: list) -> list:
    """续跑前置修复：若尾部是带 tool_calls 的 assistant 而缺少对应 tool 结果
    （中断在工具执行过程中），补「未执行」的 tool 消息，保证消息契约合法；
    模型据此决定重试或调整，而不是丢失这段上下文。"""
    out = [dict(m) for m in messages if isinstance(m, dict)]
    if not out or out[-1].get("role") != "assistant":
        return out
    out[-1].setdefault("content", "")
    calls = out[-1].get("tool_calls") or []
    done = {str(m.get("tool_call_id") or "") for m in out if m.get("role") == "tool"}
    for call in calls:
        cid = str((call or {}).get("id") or "")
        if cid and cid not in done:
            out.append({
                "role": "tool", "tool_call_id": cid,
                "name": str(((call or {}).get("function") or {}).get("name") or ""),
                "content": _serialize(
                    {"error": "运行中断：该工具调用未执行，请自行决定是否重试"}),
            })
    return out


# ============================ 工具 schema ============================

_PLUGIN_TYPE_SCHEMA = {
    "string": {"type": "string"},
    "number": {"type": "number"},
    "integer": {"type": "integer"},
    "boolean": {"type": "boolean"},
    "object": {"type": "object"},
    "array": {"type": "array"},
}

_BROWSER_TOOLS = {
    "browser_open": {
        "description": "打开网址并等待页面加载完成",
        "properties": {
            "url": {"type": "string", "description": "要打开的网址"},
        },
        "required": ["url"],
    },
    "browser_close": {
        "description": "关闭当前页面并释放浏览器宿主（回收内存）。不清除登录态："
                       "再次 browser_open 会复用同一 profile 的 Cookie，但页面是全新的、"
                       "需重新导航。仅在浏览器任务确实结束后调用，操作中途勿调",
        "properties": {},
        "required": [],
    },
    "browser_fanout": {
        "description": "对一批 URL 并发打开并抓取（运行时 fan-out）：每个 URL 用独立隐藏会话并行加载，"
                       "互不串扰，全部完成后释放会话。mode=text 返回抽取正文（默认，截断到 4000 字），"
                       "mode=html 返回源码片段，mode=screenshot 返回各页截图路径。"
                       "适合一次比较/调研多个页面；单页深度交互仍用 browser_open + 其他浏览器工具",
        "properties": {
            "urls": {"type": "array", "items": {"type": "string"},
                     "description": "要并发抓取的 URL 列表（1-8 个）"},
            "mode": {"type": "string", "enum": ["text", "html", "screenshot"],
                     "description": "抓取模式，默认 text"},
            "selector": {"type": "string",
                         "description": "mode=text/html 时的抽取选择器（可选，默认整页正文）"},
            "timeout": {"type": "number", "default": 60,
                        "description": "单个页面的加载/抓取超时秒数，默认 60，上限 300"},
        },
        "required": ["urls"],
    },
    "browser_wait": {
        "description": "等待页面元素出现并可见；成功时附带页面状态（url/title/readyState），"
                       "据此判断是否可执行下一步操作，无需重复 wait。到 timeout 仍不满足"
                       "则失败（ELEMENT_TIMEOUT），报错附带页面诊断（加载状态 / iframe 数 / "
                       "相似候选节点），据此换策略，勿原样重试",
        "properties": {
            "selector": {"type": "string", "description": "CSS 选择器"},
            "visible": {"type": "boolean", "description": "是否要求元素可见",
                        "default": True},
            "timeout": {"type": "number",
                        "description": "最长等待秒数（默认 30，上限 120；超上限按 120 计）。"
                                       "判断是慢加载页面（首屏接口/懒加载耗时长）时，"
                                       "重试请显式加大到 30~120，不要原样重试",
                        "default": 30.0},
        },
        "required": ["selector"],
    },
    "browser_click": {
        "description": "点击页面元素；选择器不可靠时可用 x/y 按视口坐标直接点击"
                       "（坐标可取自 browser_extract 返回的 rect）",
        "properties": {
            "selector": {"type": "string", "description": "CSS 选择器（指定 x/y 时不使用）"},
            "use_cdp": {"type": "boolean", "description": "是否使用真实鼠标事件",
                        "default": False},
            "x": {"type": "number",
                  "description": "点击 X 坐标（视口 CSS 像素，与 browser_extract 的 rect 同基准；"
                                 "页面滚动后坐标失效，需点击前即时提取）；与 y 同时提供时直接坐标点击"},
            "y": {"type": "number", "description": "点击 Y 坐标（视口 CSS 像素）"},
            "timeout": {"type": "number", "default": 30,
                        "description": "最长等待秒数，默认 30，上限 120；慢页面可显式加大，勿原样重试"},
        },
        "required": [],
    },
    "browser_input": {
        "description": "聚焦并清空元素后输入文本",
        "properties": {
            "selector": {"type": "string", "description": "CSS 选择器"},
            "text": {"type": "string", "description": "要输入的文本"},
            "timeout": {"type": "number", "default": 30,
                        "description": "最长等待秒数，默认 30，上限 120；慢页面可显式加大，勿原样重试"},
        },
        "required": ["selector", "text"],
    },
    "browser_extract": {
        "description": "提取元素文本 / 属性 / 内部 HTML，并返回包围盒 rect（视口坐标，"
                       "可直接用于 browser_click 的 x/y 坐标点击）；"
                       "in_iframes=true 时顶层未命中会继续在同源 iframe 内查找",
        "properties": {
            "selector": {"type": "string", "description": "CSS 选择器"},
            "mode": {"type": "string", "enum": ["text", "attr", "html"],
                     "description": "提取模式，默认 text"},
            "attr": {"type": "string", "description": "mode=attr 时的属性名"},
            "in_iframes": {"type": "boolean",
                           "description": "顶层文档未命中时继续在各同源 iframe 内查找"
                                          "（跨源 iframe 无法访问，自动跳过）",
                           "default": False},
            "timeout": {"type": "number", "default": 30,
                        "description": "最长等待秒数，默认 30，上限 120；慢页面可显式加大，勿原样重试"},
        },
        "required": ["selector"],
    },
    "browser_js": {
        "description": "在页面主框架执行 JS 并返回结果",
        "properties": {
            "script": {"type": "string", "description": "要执行的 JavaScript"},
            "timeout": {"type": "number", "default": 30,
                        "description": "最长等待秒数，默认 30，上限 120；慢页面可显式加大，勿原样重试"},
        },
        "required": ["script"],
    },
    "browser_pick": {
        "description": "枚举当前视口内可点击元素（编号 + 文本/类名 + 中心坐标 x/y）。"
                       "选中的编号可用其 x/y 传给 browser_click 完成点击；"
                       "选择器写不出来（动态列表、hash 类名）时用它定位目标",
        "properties": {
            "query": {"type": "string",
                      "description": "可选关键词：按 文本/alt/aria-label/标题/类名 过滤候选"
                                     "（不区分大小写）；留空返回视口内前 50 个可点击元素"},
            "timeout": {"type": "number", "default": 30,
                        "description": "最长等待秒数，默认 30，上限 120；慢页面可显式加大，勿原样重试"},
        },
        "required": [],
    },
    "browser_screenshot": {
        "description": "对当前页面截图并保存为 PNG，返回绝对路径 path；"
                       "可直接使用该路径，无需搜索文件",
        "properties": {
            "full_page": {"type": "boolean", "description": "是否截取整页",
                          "default": False},
        },
        "required": [],
    },
    "browser_upload_file": {
        "description": "向页面的 <input type=file>（可隐藏，不依赖任何「上传/导入」按钮）"
                       "注入本地文件：直接把文件塞进 file input 并触发 change，"
                       "通用覆盖拖拽上传 / 隐藏上传组件。用于在表单里上传文件",
        "properties": {
            "selector": {"type": "string",
                         "description": "目标 <input type=file> 的选择器（隐藏 input 也可）"},
            "path": {"type": "string",
                     "description": "要上传的本地文件绝对路径（浏览器进程需可读）"},
            "timeout": {"type": "number", "default": 30,
                        "description": "最长等待秒数，默认 30，上限 120"},
        },
        "required": ["selector", "path"],
    },
    "browser_set_clipboard": {
        "description": "把内容写入系统剪贴板（纯文本 + 富文本 HTML）并模拟 Ctrl+V 粘贴到目标元素，"
                       "通用覆盖富文本编辑器 / contenteditable 等「无法直接赋值」的输入场景，"
                       "不依赖特定编辑器（只需目标支持粘贴）",
        "properties": {
            "text": {"type": "string",
                     "description": "要粘贴的纯文本（作为 CF_UNICODETEXT 回退）"},
            "html": {"type": "string",
                     "description": "要粘贴的富文本 HTML 片段（写入 CF_HTML；不传则只纯文本）"},
            "focus_selector": {"type": "string",
                               "description": "粘贴前聚焦/点击的元素选择器（contenteditable 需先聚焦）"},
            "paste": {"type": "boolean", "default": True,
                      "description": "是否在写入剪贴板后模拟 Ctrl+V 粘贴"},
            "timeout": {"type": "number", "default": 30,
                        "description": "最长等待秒数，默认 30，上限 120"},
        },
        "required": [],
    },
}


_BUILTIN_TOOLS = {
    "run_command": {
        "description": "在 Agent 工作区或已启用技能目录内执行 shell 命令（Windows 使用 cmd.exe），"
                       "返回 stdout、stderr、退出码与绝对工作目录",
        "properties": {
            "command": {"type": "string", "description": "要执行的命令"},
            "cwd": {"type": "string",
                    "description": "工作区根或技能目录，默认工作区根目录"},
            "timeout": {"type": "number", "default": 300,
                        "description": "超时秒数，默认 300，受节点剩余时间限制"},
        },
        "required": ["command"],
    },
    "read_file": {
        "description": "读取 Agent 工作区或已启用技能目录内的文本文件，可指定起始行与最大行数",
        "properties": {
            "path": {"type": "string",
                     "description": "相对工作区根的路径，或工作区/技能目录内的绝对路径"},
            "start_line": {"type": "integer", "default": 1,
                           "description": "起始行号，从 1 开始"},
            "max_lines": {"type": "integer", "default": 200,
                          "description": "最多读取行数，默认 200"},
        },
        "required": ["path"],
    },
    "write_file": {
        "description": "向 Agent 工作区或已启用技能目录内的文本文件写入内容，自动创建父目录",
        "properties": {
            "path": {"type": "string",
                     "description": "相对工作区根的路径，或工作区/技能目录内的绝对路径"},
            "content": {"type": "string", "description": "要写入的文本内容"},
            "append": {"type": "boolean", "default": False,
                       "description": "是否追加；默认覆盖"},
        },
        "required": ["path", "content"],
    },
    "list_files": {
        "description": "列出 Agent 工作区或已启用技能目录下的文件与子目录",
        "properties": {
            "path": {"type": "string",
                     "description": "相对工作区根的目录路径，默认根目录"},
            "pattern": {"type": "string",
                        "description": "通配符，例如 *.py 或 **/*.md"},
            "recursive": {"type": "boolean", "default": False,
                          "description": "是否递归列出，默认否"},
        },
        "required": [],
    },
    "http_request": {
        "description": "发起 HTTP/HTTPS 请求，返回状态码、响应头和正文。"
                       "默认拒绝本机、内网和云元数据地址；"
                       "响应超过 1MB 会截断，二进制内容会保存到工作区并返回路径；"
                       "text/html 正文会自动抽取为纯文本（结果带 body_format=html_text）",
        "properties": {
            "url": {"type": "string", "description": "完整的 http/https URL"},
            "method": {"type": "string",
                       "enum": ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"],
                       "default": "GET",
                       "description": "请求方法，默认 GET"},
            "headers": {
                "type": "object",
                "description": "请求头键值对，例如 {\"Accept\": \"application/json\"}",
                "additionalProperties": {"type": "string"},
            },
            "body": {"type": "string",
                     "description": "请求体文本；GET/HEAD 不允许携带"},
            "timeout": {"type": "number", "default": 300,
                        "description": "超时秒数，默认 300，最大 300，受节点剩余时间限制"},
            "proxy": {"type": "string",
                      "description": "可选，本次请求使用的代理 URL（http://[用户名:密码@]host:port，"
                                     "或 socks5://host:port）。不传则沿用「通用设置 → 请求代理」"
                                     "里配置的代理；传空字符串表示本次明确直连、绕过代理"},
        },
        "required": ["url"],
    },
    "pick_file": {
        "description": "在用户电脑上弹出原生「打开文件」对话框，由用户亲自选择一个本地文件（不受工作区限制）。"
                       "调用前先用一句话告诉用户要选什么类型的文件；用户选中后："
                       "文本类返回文件内容（超 64KB 截断），图片类在视觉模型下以压缩图像回传（可直接查看），"
                       "其它二进制只返回路径与大小。用户取消时 selected=false，请提示用户重新选择或改用其它方式获取文件",
        "properties": {
            "title": {"type": "string",
                      "description": "对话框提示语，说明要选什么文件，例如「选择要处理的产品图」"},
            "filter": {"type": "string",
                       "description": "可选，文件类型过滤，格式「显示名|*.ext;*.ext」，"
                                      "例如「图片|*.png;*.jpg;*.jpeg;*.webp;*.gif」"},
            "initial_dir": {"type": "string",
                            "description": "可选，对话框打开时定位的目录，默认 Agent 工作区"},
        },
        "required": [],
    },
    "save_memory": {
        "description": "覆盖保存 Agent 记忆（长期有效的事实/偏好/约定，勿写临时对话内容）。"
                       "scope=global 保存所有 Agent 共享的记忆；"
                       "scope=agent 保存当前 Agent 专属记忆。text 为覆盖后的完整文本（非追加）。",
        "properties": {
            "scope": {"type": "string", "enum": ["global", "agent"],
                      "description": "global=全局共享记忆，agent=当前 Agent 专属记忆"},
            "text": {"type": "string", "description": "覆盖后的完整记忆文本"},
        },
        "required": ["scope", "text"],
    },
    "ask_user": {
        "description": "向用户反问以获取缺失的关键信息。"
                       "当目标不明确、参数缺失或存在多个可行分支需要用户决策时调用，"
                       "不要凭猜测继续。仅在执行中确实需要用户决策时使用，"
                       "不要用于普通对话或信息确认。",
        "properties": {
            "prompt": {"type": "string",
                       "description": "要向用户反问的问题（一句话说明为什么需要该信息）"},
            "options": {"type": "array",
                        "items": {"type": "string"},
                        "description": "候选答案 2-6 个，简短；不给则用户仅能自由输入"},
            "multi": {"type": "boolean", "default": False,
                      "description": "是否允许用户多选（默认 false=单选）"},
            "allow_input": {"type": "boolean", "default": True,
                             "description": "是否允许自由输入（默认 true）"},
        },
        "required": ["prompt"],
    },
    "interrupt": {
        "description": "在任意步骤暂停本轮执行，等待用户确认后再继续（与审批不同：由你在任意步骤主动请求）。"
                       "用于：即将执行不可逆/高风险操作前征求意见、方案有分歧需要用户拍板、"
                       "或希望用户中途介入调整方向。用户选择「继续」后本工具返回其决定并继续执行；"
                       "选择「放弃」则据此调整或结束。普通信息确认请用 ask_user。",
        "properties": {
            "reason": {"type": "string",
                       "description": "暂停原因（一句话说明为什么需要用户确认）"},
            "options": {"type": "array", "items": {"type": "string"},
                        "description": "候选决定 2-4 个，例如 [\"继续\",\"跳过\",\"修改方案\"]；"
                                       "不给则用户只能选「继续执行」或「放弃」"},
        },
        "required": ["reason"],
    },
}


# 桌面 Computer Use 工具（Mariner 归一化坐标 0–999，基于全虚拟桌面逻辑范围）
# 坐标参数说明统一为：0–999 归一化值，基于全部显示器拼接后的虚拟桌面逻辑坐标，
# 0=左/上边缘，999=右/下边缘，与屏幕数量 / DPI 缩放无关。
_COMPUTER_TOOLS = {
    "computer_screenshot": {
        "description": "对全部显示器（虚拟桌面）截图并保存为 JPEG 临时文件，"
                       "返回 {ok, path, width, height, scale, frame_id}；"
                       "scale = 图像宽 / 虚拟桌面逻辑宽，可用于将图像像素坐标换算回 0–999 归一化坐标；"
                       "在视觉模型下截图会以压缩图像直接回传给模型供定位参考",
        "properties": {},
        "required": [],
    },
    "computer_click": {
        "description": "在指定归一化坐标处点击鼠标（0–999，基于全虚拟桌面逻辑范围）；"
                       "button 支持 left / right / middle，clicks=2 为双击",
        "properties": {
            "x": {"type": "integer", "minimum": 0, "maximum": 999,
                  "description": "X 归一化坐标（0–999，全虚拟桌面逻辑范围，与屏幕数量/DPI 无关）"},
            "y": {"type": "integer", "minimum": 0, "maximum": 999,
                  "description": "Y 归一化坐标（0–999，全虚拟桌面逻辑范围，与屏幕数量/DPI 无关）"},
            "button": {"type": "string", "enum": ["left", "right", "middle"],
                       "default": "left", "description": "鼠标按键，默认 left"},
            "clicks": {"type": "integer", "minimum": 1, "maximum": 3,
                       "default": 1, "description": "点击次数，2 为双击，默认 1"},
        },
        "required": ["x", "y"],
    },
    "computer_move": {
        "description": "将鼠标光标移动到指定归一化坐标（0–999，基于全虚拟桌面逻辑范围），不按下按键",
        "properties": {
            "x": {"type": "integer", "minimum": 0, "maximum": 999,
                  "description": "X 归一化坐标（0–999，全虚拟桌面逻辑范围）"},
            "y": {"type": "integer", "minimum": 0, "maximum": 999,
                  "description": "Y 归一化坐标（0–999，全虚拟桌面逻辑范围）"},
        },
        "required": ["x", "y"],
    },
    "computer_type": {
        "description": "在焦点所在输入框内键入文本（支持中英文）；不可映射字符会返回明确错误",
        "properties": {
            "text": {"type": "string", "description": "要键入的文本"},
        },
        "required": ["text"],
    },
    "computer_key": {
        "description": "发送组合键（如 ctrl+s / alt+tab）；"
                       "危险组合键（alt+f4 / ctrl+shift+delete / ctrl+alt+del）在任何模式下均被硬拦截，不执行",
        "properties": {
            "key": {"type": "string",
                    "description": "组合键，用小写键名与 + 连接，如 ctrl+s / alt+tab / f5"},
        },
        "required": ["key"],
    },
    "computer_scroll": {
        "description": "在指定归一化坐标处滚动鼠标滚轮（dy 为垂直方向，dx 为水平方向，各 ±100 内）；"
                       "坐标 0–999 基于全虚拟桌面逻辑范围",
        "properties": {
            "x": {"type": "integer", "minimum": 0, "maximum": 999,
                  "description": "X 归一化坐标（0–999）"},
            "y": {"type": "integer", "minimum": 0, "maximum": 999,
                  "description": "Y 归一化坐标（0–999）"},
            "dx": {"type": "integer", "default": 0,
                  "description": "水平滚动量（-100 至 100，0 为不滚）"},
            "dy": {"type": "integer", "default": 0,
                  "description": "垂直滚动量（-100 至 100，正值向下滚）"},
        },
        "required": ["x", "y"],
    },
}


def _safe_tool_name(raw: str) -> str:
    """工具名收敛到 [A-Za-z0-9_-]；过长时截断并追加哈希，保证稳定。"""
    text = _TOOL_NAME_RE.sub("_", str(raw or "").strip()).strip("_")
    if not text:
        text = "tool"
    if len(text) > _TOOL_NAME_LIMIT:
        digest = hashlib.sha1(text.encode("utf-8")).hexdigest()[:8]
        text = f"{text[: _TOOL_NAME_LIMIT - 9]}_{digest}"
    return text


def _unique_tool_name(base: str, used: set) -> str:
    name = _safe_tool_name(base)
    candidate = name
    index = 2
    while candidate in used:
        suffix = f"_{index}"
        candidate = name[: _TOOL_NAME_LIMIT - len(suffix)] + suffix
        index += 1
    used.add(candidate)
    return candidate


def _plugin_input_schema(item: dict, configured: bool = False) -> dict:
    itype = str(item.get("type") or "string").strip().lower()
    if itype == "enum":
        schema: dict = {"type": "string"}
        options = item.get("options")
        if isinstance(options, list) and options:
            schema["enum"] = [str(o) for o in options]
    elif itype.startswith("file:"):
        schema = {"type": "string"}
    else:
        schema = dict(_PLUGIN_TYPE_SCHEMA.get(itype, {"type": "string"}))
    desc = str(item.get("description") or item.get("label") or "").strip()
    if configured:
        desc = (desc + "（已配置默认值，可省略）").strip()
    if desc:
        schema["description"] = desc
    if item.get("default") not in (None, ""):
        schema["default"] = item["default"]
    return schema


def _plugin_schema(name: str, tool: dict, defaults: dict | None = None) -> dict:
    defaults = defaults if isinstance(defaults, dict) else {}
    props: dict = {}
    required: list = []
    for item in tool.get("inputs") or []:
        if not isinstance(item, dict):
            continue
        fname = str(item.get("name") or "").strip()
        if not fname:
            continue
        configured = fname in defaults
        props[fname] = _plugin_input_schema(item, configured)
        if item.get("required") and not configured:
            required.append(fname)
    params: dict = {"type": "object", "properties": props}
    if required:
        params["required"] = required
    return {
        "type": "function",
        "function": {
            "name": name,
            "description": str(tool.get("description") or tool.get("label") or ""),
            "parameters": params,
        },
    }


def _browser_schema(name: str, browser_name: str) -> dict:
    spec = _BROWSER_TOOLS[browser_name]
    params: dict = {
        "type": "object",
        "properties": {k: dict(v) for k, v in spec["properties"].items()},
    }
    if spec["required"]:
        params["required"] = list(spec["required"])
    return {
        "type": "function",
        "function": {
            "name": name,
            "description": spec["description"],
            "parameters": params,
        },
    }


def _computer_schema(name: str, computer_name: str) -> dict:
    spec = _COMPUTER_TOOLS[computer_name]
    params: dict = {
        "type": "object",
        "properties": {k: dict(v) for k, v in spec["properties"].items()},
    }
    if spec["required"]:
        params["required"] = list(spec["required"])
    return {
        "type": "function",
        "function": {
            "name": name,
            "description": spec["description"],
            "parameters": params,
        },
    }


def _builtin_schema(name: str, tool_name: str) -> dict:
    spec = _BUILTIN_TOOLS[tool_name]
    params: dict = {
        "type": "object",
        "properties": {k: dict(v) for k, v in spec["properties"].items()},
    }
    if spec["required"]:
        params["required"] = list(spec["required"])
    return {
        "type": "function",
        "function": {
            "name": name,
            "description": spec["description"],
            "parameters": params,
        },
    }


def _mcp_schema(name: str, tool: dict, defaults: dict | None = None) -> dict:
    """把 MCP tools/list 的工具定义转成 OpenAI function schema。"""
    defaults = defaults if isinstance(defaults, dict) else {}
    params = tool.get("inputSchema")
    if not isinstance(params, dict) or params.get("type") != "object":
        params = {"type": "object", "properties": {}}
    else:
        params = {**params, "properties": dict(params.get("properties") or {})}
    props = params["properties"]
    for fname in defaults:
        prop = props.get(fname)
        if isinstance(prop, dict):
            desc = str(prop.get("description") or "").strip()
            prop["description"] = (desc + "（已配置默认值，可省略）").strip()
    if defaults and isinstance(params.get("required"), list):
        params["required"] = [f for f in params["required"] if f not in defaults]
    return {
        "type": "function",
        "function": {
            "name": name,
            "description": str(tool.get("description") or tool.get("name") or ""),
            "parameters": params,
        },
    }


def _knowledge_schema(name: str) -> dict:
    schema = knowledge_service.tool_schema()
    schema["function"]["name"] = name
    return schema


def _knowledge_write_schema(name: str, bases: list) -> dict:
    """knowledge_write 工具 schema：向本地知识库写入文本文件（新建或覆盖）。"""
    props = {
        "base_id": {"type": "string",
                    "description": "目标知识库 ID（仅本地副本知识库可写，外部引用知识库只读）"},
        "path": {"type": "string",
                 "description": "知识库根目录内的文件相对路径（可含子目录，自动创建）；"
                                "支持新建文件或覆盖已有文件"},
        "content": {"type": "string", "description": "要写入的完整文件文本内容"},
    }
    required = ["path", "content"]
    if len(bases) == 1:
        only = bases[0]
        props["base_id"]["default"] = str(only.get("id"))
        props["base_id"]["description"] = (
            f"目标知识库 ID；当前节点仅挂载一个可写知识库"
            f"{only.get('name') or only.get('id')}（ID：{only.get('id')}），直接使用该 ID")
    else:
        props["base_id"]["description"] = (
            "目标知识库 ID，必须为以下可写知识库之一："
            + "、".join(f"{b.get('name') or b.get('id')}（{b.get('id')}）"
                        for b in bases)
            + "（外部引用知识库只读，不在其中）")
        props["base_id"]["enum"] = [str(b.get("id")) for b in bases]
        required.append("base_id")
    return {
        "type": "function",
        "function": {
            "name": name,
            "description": ("把文本文件写入挂载的知识库（新建或覆盖已有文件）；"
                            "仅本地副本知识库可写，外部引用知识库只读。"
                            "单文件不超过 1MB，仅支持常见文本格式（.md/.txt/.json/.py 等）"),
            "parameters": {"type": "object", "properties": props,
                            "required": required},
        },
    }


def _subagent_schema(name: str, config: dict) -> dict:
    """把子 Agent 暴露成一个只接收 task 的工具。"""
    desc = str(config.get("description") or config.get("name") or "").strip()
    text = (desc + "\n" if desc else "") + \
        "把完整、自包含的任务交给该子 Agent；它独立执行后返回最终结果。"
    return {
        "type": "function",
        "function": {
            "name": name,
            "description": text,
            "parameters": {
                "type": "object",
                "properties": {
                    "task": {
                        "type": "string",
                        "description": "交给子 Agent 的完整任务描述，需包含必要上下文",
                    },
                },
                "required": ["task"],
            },
        },
    }


def _knowledge_paths(value) -> list:
    """兼容字符串数组与 [{path}] 两种知识来源写法。"""
    if isinstance(value, str):
        value = [value]
    if not isinstance(value, list):
        return []
    out = []
    for item in value:
        if isinstance(item, str):
            text = item.strip()
        elif isinstance(item, dict):
            text = str(item.get("path") or "").strip()
        else:
            text = ""
        if text:
            out.append(text)
    return out


def _skill_ids(value) -> list:
    """规范化 Skill ID 列表：去空、去重并保持顺序。"""
    if isinstance(value, str):
        value = [value]
    if not isinstance(value, list):
        return []
    out: list = []
    for raw in value:
        text = str(raw or "").strip()
        if text and text not in out:
            out.append(text)
    return out


def _skill_prompt(skill_ids) -> str:
    """把节点挂载的 Skill 概要拼成系统提示词片段（正文由 skill_load 按需加载）。"""
    blocks: list[str] = []
    for skill_id in _skill_ids(skill_ids):
        try:
            skill = skill_service.get_skill(skill_id)
        except skill_service.SkillError as e:
            raise AgentError(e.code or "SKILL_NOT_FOUND",
                             e.message or str(e)) from None
        description = str(skill.get("description") or "").strip()
        if len(description) > 200:
            description = description[:200] + "…"
        title = str(skill.get("name") or skill_id).strip()
        try:
            folder = skill_service.skill_path(skill_id)
        except skill_service.SkillError:
            folder = None
        line = f"- {title}（id: {skill_id}）"
        if description:
            line += f"：{description}"
        if folder is not None:
            line += f"\n  目录：{folder}"
        blocks.append(line)
    if not blocks:
        return ""
    return ("# 已启用技能\n\n"
            "以下技能按需加载：需要完整步骤时调用 skill_load 工具，"
            "参数 id 使用括号中的标识；不要凭空假设技能内容。\n"
            "技能目录已加入可用路径范围：可直接用 read_file/list_files/run_command "
            "读取或执行其中的脚本与资源（例如在技能目录内运行 python 脚本、写入 .env）。"
            "相对路径请以该技能目录为基准，绝对路径直接使用每条技能下方「目录：」给出的路径。\n\n"
            + "\n".join(blocks))


def _skill_tool_schema(name: str) -> dict:
    return {
        "type": "function",
        "function": {
            "name": name,
            "description": "加载已启用技能的说明正文；可选读取技能目录内的文本资源文件",
            "parameters": {
                "type": "object",
                "properties": {
                    "id": {"type": "string",
                           "description": "技能标识（系统提示词中括号里的 id）"},
                    "file": {"type": "string",
                             "description": "可选：技能目录内的相对文件路径"},
                },
                "required": ["id"],
            },
        },
    }


def _run_skill_tool(entry: dict, args: dict) -> dict:
    skill_id = _require_str(args, "id")
    allowed = entry.get("ids") or []
    if skill_id not in allowed:
        raise RuntimeError(f"未启用的技能：{skill_id}")
    if str(args.get("file") or "").strip():
        try:
            return skill_service.read_skill_file(skill_id, str(args.get("file")))
        except skill_service.SkillError as e:
            raise RuntimeError(e.message or str(e)) from None
    try:
        skill = skill_service.get_skill(skill_id)
    except skill_service.SkillError as e:
        raise RuntimeError(e.message or str(e)) from None
    body = str(skill.get("content") or "").strip()
    if not body:
        raise RuntimeError(f"技能 {skill_id} 正文为空")
    if len(body) > _MAX_SKILL_CHARS:
        raise RuntimeError(
            f"技能 {skill_id} 正文超过 {_MAX_SKILL_CHARS} 字符限制")
    try:
        folder = skill_service.skill_path(skill_id)
    except skill_service.SkillError:
        folder = None
    return {
        "id": skill_id,
        "name": str(skill.get("name") or skill_id),
        "description": str(skill.get("description") or ""),
        "dir": str(folder) if folder is not None else "",
        "files": skill.get("files") or [],
        "content": body,
    }


def _effective_plugin_defaults(global_defaults: dict, node_params) -> dict:
    """全局默认值叠加节点级参数；节点传空值表示取消该默认值。"""
    effective = dict(global_defaults)
    if not isinstance(node_params, dict):
        return effective
    for key, value in node_params.items():
        name = str(key or "").strip()
        if not name:
            continue
        empty = value is None or value == "" or (
            isinstance(value, (list, dict)) and not value)
        if empty:
            effective.pop(name, None)
        else:
            effective[name] = value
    return effective


def _build_tools(specs, *, knowledge_paths=None, knowledge_bases=None, skills=None,
                 mcp_factory=None,
                 clients=None, warnings=None, tool_params=None) -> list:
    """解析 tools 声明，返回 [{name, schema, kind, ...}]（名称唯一且合法）。

    MCP 服务不可用时只记录 warning 并跳过该服务的工具，不阻塞其他工具。
    """
    if not isinstance(specs, list):
        specs = []
    entries: list = []
    used: set = set()
    seen: set = set()
    clients = clients if isinstance(clients, dict) else {}
    warnings = warnings if isinstance(warnings, list) else []
    factory = mcp_factory or mcp_client.open_client
    failed_servers: set = set()
    for raw in specs:
        text = str(raw or "").strip()
        if not text or text in seen:
            continue
        seen.add(text)
        if text.startswith("builtin:"):
            builtin_name = text.split(":", 1)[1].strip()
            if builtin_name == "proxy":
                # 历史配置兼容：代理已改为 PAC 全局方案（settings.proxy），旧勾选直接忽略
                continue
            if builtin_name not in _BUILTIN_TOOLS:
                raise AgentError("NODE_AGENT_TOOL_INVALID",
                                 f"未知内置工具：{builtin_name}")
            name = _unique_tool_name(builtin_name, used)
            entries.append({
                "name": name,
                "schema": _builtin_schema(name, builtin_name),
                "kind": "builtin",
                "builtin": builtin_name,
            })
        elif text.startswith("plugin:"):
            parts = text.split(":", 2)
            if len(parts) != 3 or not parts[1].strip() or not parts[2].strip():
                raise AgentError("NODE_AGENT_TOOL_INVALID",
                                 f"插件工具格式错误：{text}（应为 plugin:<id>:<tool>）")
            plugin_id, tool_name = parts[1].strip(), parts[2].strip()
            try:
                plugin_service.get_plugin(plugin_id)
                tool = plugin_service.plugin_tool(plugin_id, tool_name)
            except plugin_service.PluginError as e:
                raise AgentError(e.code or "NODE_AGENT_TOOL_INVALID",
                                 e.message or str(e)) from None
            name = _unique_tool_name(f"plugin_{plugin_id}_{tool_name}", used)
            node_params = (tool_params or {}).get(text) if isinstance(tool_params, dict) else None
            defaults = _effective_plugin_defaults(
                plugin_service.tool_defaults(plugin_id, tool_name), node_params)
            entries.append({
                "name": name,
                "schema": _plugin_schema(name, tool, defaults),
                "kind": "plugin",
                "plugin_id": plugin_id,
                "tool": tool_name,
                "defaults": defaults,
            })
        elif text.startswith("browser:"):
            browser_name = text.split(":", 1)[1].strip()
            if browser_name not in _BROWSER_TOOLS:
                raise AgentError("NODE_AGENT_TOOL_INVALID",
                                 f"未知浏览器工具：{browser_name}")
            name = _unique_tool_name(browser_name, used)
            entries.append({
                "name": name,
                "schema": _browser_schema(name, browser_name),
                "kind": "browser",
                "browser": browser_name,
            })
        elif text.startswith("mcp:"):
            parts = text.split(":", 2)
            if len(parts) != 3 or not parts[1].strip() or not parts[2].strip():
                raise AgentError(
                    "NODE_AGENT_TOOL_INVALID",
                    f"MCP 工具格式错误：{text}（应为 mcp:<服务id>:<工具名>）")
            server_id, tool_name = parts[1].strip(), parts[2].strip()
            if server_id in failed_servers:
                continue
            client = clients.get(server_id)
            try:
                if client is None:
                    client = factory(server_id)
                    clients[server_id] = client
                    tools = client.list_tools()
                else:
                    tools = client.list_tools()
            except Exception as e:  # noqa: BLE001 —— 服务不可用不阻塞其他工具
                if client is not None:
                    clients.pop(server_id, None)
                    try:
                        client.close()
                    except Exception:  # noqa: BLE001
                        pass
                failed_servers.add(server_id)
                warnings.append(
                    f"MCP 服务 {server_id} 不可用：{getattr(e, 'message', '') or e}")
                continue
            tool = next((t for t in tools
                         if str(t.get("name") or "").strip() == tool_name), None)
            if tool is None:
                raise AgentError("NODE_AGENT_MCP_TOOL_NOT_FOUND",
                                 f"MCP 服务 {server_id} 中不存在工具：{tool_name}")
            name = _unique_tool_name(f"mcp_{server_id}_{tool_name}", used)
            try:
                server = mcp_client.get_server(server_id)
            except mcp_client.McpError:
                server = {}
            defaults = {
                str(k): v for k, v in
                ((server.get("tool_defaults") or {}).get(tool_name) or {}).items()
                if v not in (None, "")
            }
            entries.append({
                "name": name,
                "schema": _mcp_schema(name, tool, defaults),
                "kind": "mcp",
                "server_id": server_id,
                "tool": tool_name,
                "defaults": defaults,
            })
        elif text.startswith("subagent:"):
            subagent_id = text.split(":", 1)[1].strip()
            if not subagent_id:
                raise AgentError(
                    "NODE_AGENT_TOOL_INVALID",
                    f"子 Agent 格式错误：{text}（应为 subagent:<id>）")
            try:
                config = subagent_service.get_subagent(subagent_id)
            except subagent_service.SubagentError:
                warnings.append(f"子 Agent {subagent_id} 不存在，已跳过")
                continue
            ref_agent = str(config.get("ref_agent") or "").strip()
            if ref_agent:
                # 绑定全局 Agent：子 Agent 库条目只是引用壳，执行走被引用 Agent 的
                # 独立会话/工作区（agentref 分支），此处解析被引用档案
                from . import agent_profile_service
                try:
                    gdoc = agent_profile_service.get_agent(ref_agent)
                except agent_profile_service.AgentProfileError:
                    warnings.append(
                        f"子 Agent {subagent_id} 绑定的全局 Agent {ref_agent} "
                        f"不存在，已跳过")
                    continue
                gname = str(gdoc.get("name") or ref_agent)
                gdesc = str(gdoc.get("description") or gname)
                name = _unique_tool_name(f"subagent_{subagent_id}", used)
                entries.append({
                    "name": name,
                    "schema": _subagent_schema(name, {
                        "description": (
                            f"{gdesc}（绑定全局 Agent「{gname}」：独立会话与工作区，"
                            f"全自动执行）"),
                    }),
                    "kind": "subagent",
                    "subagent_id": ref_agent,
                    "agent_ref": True,
                    "config": {**config, "ref_agent": ref_agent,
                               "ref_agent_name": gname},
                })
            else:
                name = _unique_tool_name(f"subagent_{subagent_id}", used)
                entries.append({
                    "name": name,
                    "schema": _subagent_schema(name, config),
                    "kind": "subagent",
                    "subagent_id": subagent_id,
                    "config": config,
                })
        elif text.startswith("agentref:"):
            ref_id = text.split(":", 1)[1].strip()
            if not ref_id:
                raise AgentError(
                    "NODE_AGENT_TOOL_INVALID",
                    f"全局 Agent 引用格式错误：{text}（应为 agentref:<id>）")
            from . import agent_profile_service
            try:
                doc = agent_profile_service.get_agent(ref_id)
            except agent_profile_service.AgentProfileError:
                warnings.append(f"全局 Agent {ref_id} 不存在，已跳过")
                continue
            name = _unique_tool_name(f"subagent_{ref_id}", used)
            desc = str(doc.get("description") or doc.get("name") or ref_id)
            entries.append({
                "name": name,
                "schema": _subagent_schema(name, {
                    "description": f"{desc}（全局 Agent：独立会话与工作区，全自动执行）",
                }),
                "kind": "subagent",
                "subagent_id": ref_id,
                "agent_ref": True,
                "config": {
                    "id": ref_id,
                    "name": str(doc.get("name") or ref_id),
                    "description": desc,
                },
            })
        elif text.startswith("computer:"):
            computer_name = text.split(":", 1)[1].strip()
            if computer_name not in _COMPUTER_TOOLS:
                raise AgentError("NODE_AGENT_TOOL_INVALID",
                                 f"未知桌面操作工具：{computer_name}")
            # settings 门控：默认关闭时整体跳过并记 warning
            from . import settings_service
            all_settings = settings_service.get_all()
            if not all_settings.get("computer_use_enabled"):
                warnings.append(
                    f"桌面操作工具 {computer_name} 已跳过："
                    f"设置 computer_use_enabled 为 False（默认关闭），请先开启桌面操作设置")
                continue
            name = _unique_tool_name(computer_name, used)
            entries.append({
                "name": name,
                "schema": _computer_schema(name, computer_name),
                "kind": "computer",
                "computer": computer_name,
            })
        elif text.startswith("canvas:"):
            # 画布工具族：工作流画布 Agent 的草稿操作工具，定义与执行器
            # 由 workflow_agent_service 持有（画布语境自动授予，不进 profile 危险工具面）
            from . import workflow_agent_service
            canvas_name = text.split(":", 1)[1].strip()
            if canvas_name == "*":
                # 通配：展开为全部画布工具
                canvas_names = list(workflow_agent_service.CANVAS_TOOL_NAMES)
            elif canvas_name in workflow_agent_service.CANVAS_TOOL_NAMES:
                canvas_names = [canvas_name]
            else:
                raise AgentError(
                    "NODE_AGENT_TOOL_INVALID", f"未知画布工具：{canvas_name}")
            for canvas_tool in canvas_names:
                entry = workflow_agent_service.canvas_tool_entry(canvas_tool)
                entry["name"] = _unique_tool_name(entry["name"], used)
                entries.append(entry)
        else:
            raise AgentError(
                "NODE_AGENT_TOOL_INVALID",
                f"工具格式错误：{text}（应为 builtin:<name>、plugin:<id>:<tool>、"
                f"browser:<name>、mcp:<server>:<tool>、computer:<name>、"
                f"subagent:<id>、agentref:<id> 或 canvas:<name>）")
    sources = _knowledge_paths(knowledge_paths)
    if sources:
        name = _unique_tool_name("knowledge_search", used)
        entries.append({
            "name": name,
            "schema": _knowledge_schema(name),
            "kind": "knowledge",
            "paths": sources,
        })
    # 本地可写知识库 → knowledge_write 工具（外部引用库不含在可写列表内，天然只读）
    writable = [b for b in (knowledge_bases or [])
                if isinstance(b, dict) and str(b.get("id") or "").strip()]
    if writable:
        name = _unique_tool_name("knowledge_write", used)
        entries.append({
            "name": name,
            "schema": _knowledge_write_schema(name, writable),
            "kind": "knowledge_write",
            "bases": writable,
        })
    skill_ids = _skill_ids(skills)
    if skill_ids:
        name = _unique_tool_name("skill_load", used)
        entries.append({
            "name": name,
            "schema": _skill_tool_schema(name),
            "kind": "skill",
            "ids": skill_ids,
        })
    return entries


# ============================ 内置工具执行 ============================

def _safe_segment(value) -> str:
    text = _SAFE_SEGMENT_RE.sub("_", str(value or "")).strip("_")
    return text or "unknown"


def _require_str(args: dict, key: str) -> str:
    value = str(args.get(key) or "").strip()
    if not value:
        raise RuntimeError(f"缺少参数 {key}")
    return value


# ---- 内置命令 / 文件工具（限定在项目根内） ----

def _int_arg(value, default: int, minimum: int, maximum: int) -> int:
    try:
        number = int(float(value))
    except (TypeError, ValueError):
        number = default
    return max(minimum, min(maximum, number))


def _clip_text(text: str, limit: int) -> tuple[str, bool]:
    if len(text) <= limit:
        return text, False
    return text[:limit] + "\n…（已截断）", True


def _rel_path(path: Path, root: Path) -> str:
    try:
        return path.relative_to(root).as_posix()
    except ValueError:
        return str(path)


def _resolve_workspace_path(raw, root: Path, *, must_exist: bool = False,
                            extra_roots=()) -> Path:
    """相对路径按工作区根解析；允许挂载技能目录，拒绝其它越界路径。"""
    text = str(raw or "").strip()
    if not text:
        raise RuntimeError("缺少参数 path")
    candidate = Path(text)
    if not candidate.is_absolute():
        candidate = root / candidate
    try:
        resolved = candidate.resolve()
    except OSError as e:
        raise RuntimeError(f"路径解析失败：{e}") from None
    allowed = (root, *extra_roots)
    if not any(_is_within(resolved, base) for base in allowed):
        raise RuntimeError(f"路径超出工作区/技能目录范围：{text}")
    if must_exist and not resolved.exists():
        raise RuntimeError(f"路径不存在：{text}")
    return resolved


def _is_within(path: Path, base: Path) -> bool:
    try:
        path.relative_to(base)
        return True
    except ValueError:
        return False


def _agent_workspace(data: dict, workflow_id: str, node_id: str) -> Path:
    """解析 Agent 工作区：节点自定义目录优先，否则使用 data/workspaces/<工作流>/<节点>。"""
    raw = str(data.get("workspace") or "").strip()
    if raw:
        candidate = Path(raw).expanduser()
        if not candidate.is_absolute():
            candidate = workflow_service.project_root() / candidate
        try:
            path = candidate.resolve()
        except OSError as e:
            raise AgentError("NODE_WORKSPACE_INVALID", f"工作区路径解析失败：{e}") from None
        if path.exists() and not path.is_dir():
            raise AgentError("NODE_WORKSPACE_INVALID", f"工作区不是目录：{raw}")
    else:
        path = (workflow_service.project_root() / "data" / "workspaces"
                / _safe_segment(workflow_id or "default")
                / _safe_segment(node_id or "agent"))
    try:
        path.mkdir(parents=True, exist_ok=True)
    except OSError as e:
        raise AgentError("NODE_WORKSPACE_INVALID", f"无法创建工作区：{e}") from None
    return path


def _kill_process(proc) -> None:
    try:
        proc.kill()
    except Exception:  # noqa: BLE001
        pass
    try:
        proc.wait(timeout=2)
    except Exception:  # noqa: BLE001
        pass


def _run_shell(command: str, cwd: Path, timeout: float, cancel_event) -> dict:
    """执行 shell 命令；超时/取消时终止进程，返回裁剪后的输出。"""
    popen_kw = {}
    if os.name == "nt":
        popen_kw["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    # 将用户配置的命令搜索路径追加到 PATH，使子进程能解析 npx / uvx 等命令
    from . import settings_service
    user_paths = settings_service.get_all().get("command_env_paths", [])
    env = None
    if user_paths:
        env = os.environ.copy()
        env["PATH"] = os.pathsep.join(user_paths + [env.get("PATH", "")])
    try:
        proc = subprocess.Popen(
            command, shell=True, cwd=str(cwd),
            stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, encoding="utf-8", errors="replace",
            env=env, **popen_kw)
    except OSError as e:
        raise RuntimeError(f"命令启动失败：{e}") from None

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

    readers = [
        threading.Thread(target=_reader, args=(proc.stdout, out_chunks), daemon=True),
        threading.Thread(target=_reader, args=(proc.stderr, err_chunks), daemon=True),
    ]
    for thread in readers:
        thread.start()

    deadline = time.monotonic() + timeout
    timed_out = False
    cancelled = False
    while True:
        try:
            proc.wait(timeout=0.1)
            break
        except subprocess.TimeoutExpired:
            if cancel_event is not None and cancel_event.is_set():
                cancelled = True
                _kill_process(proc)
                break
            if time.monotonic() >= deadline:
                timed_out = True
                _kill_process(proc)
                break
    for thread in readers:
        thread.join(timeout=2)

    if cancelled:
        raise AgentError("NODE_CANCELLED", "Agent 节点已取消")
    if timed_out:
        raise RuntimeError(f"命令超时（{timeout:g}s）")
    stdout, out_truncated = _clip_text("".join(out_chunks), _COMMAND_OUTPUT_LIMIT)
    stderr, err_truncated = _clip_text("".join(err_chunks), _COMMAND_OUTPUT_LIMIT)
    return {
        "stdout": stdout,
        "stderr": stderr,
        "exit_code": proc.returncode,
        "truncated": out_truncated or err_truncated,
    }


def _builtin_run_command(args: dict, remaining: float, cancel_event, root: Path,
                         extra_roots=()) -> dict:
    command = _require_str(args, "command")
    cwd_raw = str(args.get("cwd") or "").strip()
    cwd = (_resolve_workspace_path(cwd_raw, root, must_exist=True, extra_roots=extra_roots)
           if cwd_raw else root)
    if not cwd.is_dir():
        raise RuntimeError(f"工作目录不存在：{cwd_raw}")
    timeout = max(1.0, min(_float_or(args.get("timeout"), 300.0), remaining))
    result = _run_shell(command, cwd, timeout, cancel_event)
    result["cwd"] = str(cwd)
    return result


def _builtin_read_file(args: dict, root: Path, extra_roots=()) -> dict:
    path = _resolve_workspace_path(_require_str(args, "path"), root, must_exist=True,
                                   extra_roots=extra_roots)
    if not path.is_file():
        raise RuntimeError("目标路径不是文件")
    raw = path.read_bytes()
    if b"\x00" in raw[:4096]:
        raise RuntimeError("目标不是文本文件")
    lines = raw.decode("utf-8", "replace").splitlines()
    start = _int_arg(args.get("start_line"), 1, 1, max(1, len(lines)))
    max_lines = _int_arg(args.get("max_lines"), 200, 1, 5000)
    selected = lines[start - 1:start - 1 + max_lines]
    content, clipped = _clip_text("\n".join(selected), _READ_FILE_LIMIT)
    return {
        "path": str(path),
        "relative_path": _rel_path(path, root),
        "content": content,
        "start_line": start,
        "total_lines": len(lines),
        "truncated": clipped or (start - 1 + max_lines < len(lines)),
    }


def _builtin_write_file(args: dict, root: Path, extra_roots=()) -> dict:
    content = str(args.get("content") or "")
    if len(content) > _WRITE_FILE_LIMIT:
        raise RuntimeError(f"写入内容过大（上限 {_WRITE_FILE_LIMIT} 字符）")
    path = _resolve_workspace_path(_require_str(args, "path"), root, extra_roots=extra_roots)
    if path.exists() and path.is_dir():
        raise RuntimeError("目标路径是目录")
    path.parent.mkdir(parents=True, exist_ok=True)
    append = bool(args.get("append", False))
    with open(path, "a" if append else "w", encoding="utf-8", newline="") as fh:
        fh.write(content)
    return {
        "path": str(path),
        "relative_path": _rel_path(path, root),
        "bytes": len(content.encode("utf-8")),
        "append": append,
    }


def _builtin_list_files(args: dict, root: Path, extra_roots=()) -> dict:
    raw = str(args.get("path") or "").strip()
    base = (_resolve_workspace_path(raw, root, must_exist=True, extra_roots=extra_roots)
            if raw else root)
    if not base.is_dir():
        raise RuntimeError("目标路径不是目录")
    pattern = str(args.get("pattern") or "").strip()
    recursive = bool(args.get("recursive", False))
    if pattern:
        iterator = base.rglob(pattern) if recursive else base.glob(pattern)
    else:
        iterator = base.rglob("*") if recursive else base.iterdir()
    entries: list[dict] = []
    for item in iterator:
        if len(entries) >= _LIST_FILES_LIMIT:
            break
        try:
            resolved = item.resolve()
            relative = _rel_path(resolved, root)
            stat = resolved.stat()
        except OSError:
            continue
        entries.append({
            "path": str(resolved),
            "relative_path": relative,
            "type": "dir" if resolved.is_dir() else "file",
            "size": stat.st_size if resolved.is_file() else 0,
        })
    entries.sort(key=lambda e: e["relative_path"])
    return {
        "entries": entries,
        "truncated": len(entries) >= _LIST_FILES_LIMIT,
    }


# 用户选文件（pick_file）后的内容分流：图片走视觉回传，文本读内容，其余只回路径
_PICK_IMAGE_EXTS = frozenset({"png", "jpg", "jpeg", "gif", "webp", "bmp"})
_PICK_TEXT_EXTS = frozenset({
    "txt", "md", "markdown", "json", "csv", "tsv", "yaml", "yml", "xml", "log",
    "js", "ts", "tsx", "jsx", "py", "css", "html", "htm", "ini", "toml",
    "sh", "cmd", "bat", "ps1", "sql", "conf", "cfg", "svg",
})
_PICK_FILE_TEXT_BYTES = 64 * 1024  # 与 read_file 的截断惯例同量级，防单条结果撑爆上下文


def _builtin_pick_file(args: dict, root: Path) -> dict:
    """弹原生文件选择对话框由用户挑选本地文件；用户取消/按类型分流返回。

    路径不受工作区围栏（用户亲选=可信输入）；但读取仍有限制：文本 ≤64KB，
    图片交由 _tool_observation_content 的视觉压缩通路（_screenshot_image_part）。
    """
    from . import dialog_service
    title = str(args.get("title") or "选择文件")[:120]
    flt = str(args.get("filter") or "")[:256]
    initial_raw = str(args.get("initial_dir") or "").strip()
    # 仅接受绝对目录；相对/越界一律回退工作区根（对话框定位失败不应中断选文件）
    initial = initial_raw if (initial_raw and Path(initial_raw).is_absolute()) else str(root)
    try:
        picked = dialog_service.pick_file(title=title, initial_dir=initial, filter=flt)
    except dialog_service.DialogError as e:
        raise RuntimeError(e.message) from None
    if not picked:
        return {"selected": False,
                "message": "用户取消了选择；请提示用户重新选择文件，或改用其它方式获取文件内容"}
    path = Path(picked)
    ext = path.suffix.lstrip(".").lower()
    try:
        size = path.stat().st_size
    except OSError:
        size = 0
    if ext in _PICK_IMAGE_EXTS:
        # 图像：_tool_observation_content 会在视觉模型下把压缩图像 part 附进观察结果
        return {
            "selected": True, "path": picked, "size": size, "kind": "image",
            "note": "图像内容以压缩图像随本结果回传（视觉模型可直接查看；"
                    "非视觉模型你只能看到路径与大小）",
        }
    if ext in _PICK_TEXT_EXTS:
        head = path.open("rb").read(_PICK_FILE_TEXT_BYTES + 1)
        truncated = len(head) > _PICK_FILE_TEXT_BYTES
        content = head[:_PICK_FILE_TEXT_BYTES].decode("utf-8", "replace")
        return {"selected": True, "path": picked, "size": size, "kind": "text",
                "content": content, "truncated": truncated}
    # 未知类型：魔数嗅探（前 4KB 含 NUL 视为二进制），文本照读、二进制只回路径
    head = path.open("rb").read(4096)
    if b"\x00" in head:
        return {"selected": True, "path": picked, "size": size, "kind": "binary",
                "note": "该文件为二进制，内容不可读；如需处理请让用户提供其它格式"}
    full = path.open("rb").read(_PICK_FILE_TEXT_BYTES + 1)
    truncated = len(full) > _PICK_FILE_TEXT_BYTES
    return {"selected": True, "path": picked, "size": size, "kind": "text",
            "content": full[:_PICK_FILE_TEXT_BYTES].decode("utf-8", "replace"),
            "truncated": truncated}


def _http_check_ip(value: str) -> None:
    text = str(value or "").split("%", 1)[0]
    try:
        ip = ipaddress.ip_address(text)
    except ValueError:
        raise RuntimeError(f"无法识别的主机地址：{value}") from None
    mapped = ip.ipv4_mapped if isinstance(ip, ipaddress.IPv6Address) else None
    check = mapped or ip
    if (not check.is_global or check.is_private or check.is_loopback
            or check.is_link_local or check.is_multicast
            or check.is_reserved or check.is_unspecified):
        raise RuntimeError(f"禁止访问本机或内网地址：{value}")


def _http_validate_url(url: str):
    """校验协议、主机名和解析出的所有 IP，阻止本机/内网/元数据地址。"""
    text = str(url or "").strip()
    if not text:
        raise RuntimeError("URL 不能为空")
    parsed = urllib.parse.urlsplit(text)
    if parsed.scheme.lower() not in ("http", "https"):
        raise RuntimeError("只支持 http/https URL")
    if parsed.username or parsed.password:
        raise RuntimeError("URL 不允许包含用户名或密码")
    host = (parsed.hostname or "").strip().rstrip(".").lower()
    if not host:
        raise RuntimeError("URL 缺少主机名")
    if host in _HTTP_BLOCKED_HOSTS or host.endswith(_HTTP_BLOCKED_SUFFIXES):
        raise RuntimeError(f"禁止访问本机或内网地址：{host}")
    try:
        port = parsed.port
    except ValueError:
        raise RuntimeError("URL 端口无效") from None
    if port is not None and not (1 <= port <= 65535):
        raise RuntimeError("URL 端口无效")
    default_port = 443 if parsed.scheme.lower() == "https" else 80
    try:
        infos = socket.getaddrinfo(
            host, port or default_port, type=socket.SOCK_STREAM)
    except OSError:
        raise RuntimeError(f"无法解析主机：{host}") from None
    addresses = {str(info[4][0]) for info in infos if info[4]}
    if not addresses:
        raise RuntimeError(f"无法解析主机：{host}")
    for address in addresses:
        _http_check_ip(address)
    return parsed


class _SafeRedirectHandler(urllib.request.HTTPRedirectHandler):
    """每一跳重定向都重新做 SSRF 校验。"""

    max_redirections = _HTTP_MAX_REDIRECTS

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        _http_validate_url(newurl)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def _http_headers(args: dict) -> dict:
    raw = args.get("headers")
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        raise RuntimeError("headers 必须是对象")
    headers: dict = {}
    for key, value in raw.items():
        name = str(key or "").strip()
        text = str(value if value is not None else "")
        if not name:
            continue
        if name.lower() in ("host", "content-length", "transfer-encoding"):
            raise RuntimeError(f"不允许自定义请求头：{name}")
        if any(ch in name + text for ch in ("\r", "\n")):
            raise RuntimeError("请求头包含非法换行")
        headers[name] = text
    return headers


def _http_request_args(args: dict):
    url = _require_str(args, "url")
    _http_validate_url(url)
    method = str(args.get("method") or "GET").strip().upper()
    if method not in {"GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"}:
        raise RuntimeError(f"不支持的请求方法：{method}")
    headers = _http_headers(args)
    raw_body = args.get("body")
    data = None
    if raw_body is not None and str(raw_body) != "":
        if method in ("GET", "HEAD"):
            raise RuntimeError(f"{method} 请求不允许携带 body")
        if isinstance(raw_body, (dict, list)):
            data = json.dumps(raw_body, ensure_ascii=False,
                              separators=(",", ":")).encode("utf-8")
        else:
            data = str(raw_body).encode("utf-8")
    headers.setdefault("User-Agent", "DaybreakDeck-Agent/1.0")
    headers.setdefault("Accept", "*/*")
    headers.setdefault("Accept-Encoding", "identity")
    return url, method, headers, data


def _http_is_text(content_type: str, raw: bytes) -> bool:
    if not content_type:
        return b"\x00" not in raw[:4096]
    if content_type.startswith("text/"):
        return True
    if content_type in _HTTP_TEXT_TYPES:
        return True
    return content_type.endswith(("+json", "+xml"))


class _HtmlTextExtractor(HTMLParser):
    """抽取 HTML 正文文本：跳过脚本/样式，块级标签插入换行，折叠多余空行。"""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self._skip_depth = 0
        self._parts: list = []

    def handle_starttag(self, tag: str, attrs) -> None:
        if tag in _HTML_SKIP_TAGS:
            self._skip_depth += 1
        elif tag in _HTML_BLOCK_TAGS:
            self._parts.append("\n")

    def handle_endtag(self, tag: str) -> None:
        if tag in _HTML_SKIP_TAGS:
            if self._skip_depth > 0:
                self._skip_depth -= 1
        elif tag in _HTML_BLOCK_TAGS:
            self._parts.append("\n")

    def handle_data(self, data: str) -> None:
        if self._skip_depth == 0:
            self._parts.append(data)


def _html_to_text(html_text: str) -> str:
    """把 HTML 抽成可读纯文本；解析失败时退回原文，保证不丢数据。"""
    extractor = _HtmlTextExtractor()
    try:
        extractor.feed(html_text)
        extractor.close()
    except Exception:  # noqa: BLE001 —— 畸形标记不应阻断 http 工具
        return html_text
    lines = [ln.strip() for ln in "".join(extractor._parts).splitlines()]
    out: list = []
    prev_blank = True
    for ln in lines:
        if ln:
            out.append(ln)
            prev_blank = False
        elif not prev_blank:
            out.append("")
            prev_blank = True
    return "\n".join(out).strip()


def _http_save_binary(raw: bytes, url: str, root: Path) -> tuple:
    name = Path(urllib.parse.urlsplit(url).path).name or "download.bin"
    name = _SAFE_FILENAME_RE.sub("_", name).strip("._")[:80] or "download.bin"
    folder = root / "http"
    folder.mkdir(parents=True, exist_ok=True)
    target = folder / f"{time.strftime('%Y%m%d-%H%M%S')}-{name}"
    target.write_bytes(raw)
    return str(target), _rel_path(target, root)


_SOCKS_GUARD = threading.Lock()
_ORIG_CREATE_CONNECTION = None


def _global_proxy_spec():
    """通用设置里配置的代理（host 为空即未配置 → None，直连）。

    浏览器侧由 PAC 分流（见 settings_service.proxy_pac_script），本函数只服务
    http_request；代理不可用不应阻断 http 工具，异常时按直连处理。"""
    try:
        from . import settings_service

        return settings_service.proxy_spec()
    except Exception:  # noqa: BLE001
        return None


def _resolve_http_proxy(args: dict, proxy_spec):
    """确定本次 http_request 的有效代理。

    优先级：per-call args["proxy"]（"" 强制直连）> 通用设置里的代理（按「走代理的域名」判定）
    > 无（直连）。返回 ("http", url) / ("socks5", spec) / None。"""
    if "proxy" in args:
        text = str(args.get("proxy") or "").strip()
        if not text:
            return None  # 显式 "" → 强制直连（屏蔽全局代理）
        low = text.lower()
        if low.startswith(("socks5://", "socks4://")):
            sp = urllib.parse.urlsplit(text)
            spec = {"protocol": "socks5", "host": sp.hostname or "",
                    "port": sp.port or 1080,
                    "username": sp.username or "", "password": sp.password or ""}
            return ("socks5", spec)
        if "://" not in text:
            text = f"http://{text}"
        return ("http", text)
    if proxy_spec:
        from . import settings_service

        # 与内置浏览器 PAC 同一套判定：仅命中 domains 的域名走代理，其余直连
        target_host = ""
        try:
            target_host = urllib.parse.urlsplit(str(args.get("url") or "")).hostname or ""
        except ValueError:
            target_host = ""
        if target_host and not settings_service.host_routed_by_spec(proxy_spec, target_host):
            return None
        if str(proxy_spec.get("protocol") or "http").lower() == "socks5":
            return ("socks5", dict(proxy_spec))
        return ("http", settings_service.proxy_http_url(proxy_spec))
    return None


def _socks_install(spec: dict) -> None:
    """临时把 socket.create_connection 挂到 PySocks（SOCKS5），使 urllib 经代理。

    仅在本进程内、对应 _socks_uninstall 前生效；用锁串行化，避免并发请求互串代理。"""
    try:
        import socks  # PySocks
    except ImportError:
        raise RuntimeError(
            "http_request 使用 socks5 代理需安装 PySocks（pip install PySocks）") from None
    phost = str(spec.get("host") or "")
    pport = int(spec.get("port") or 0)
    puser = spec.get("username") or None
    ppass = spec.get("password") or None
    _SOCKS_GUARD.acquire()
    global _ORIG_CREATE_CONNECTION
    if _ORIG_CREATE_CONNECTION is None:
        _ORIG_CREATE_CONNECTION = socket.create_connection

    def _socks_create(address, *args, **kwargs):
        host, port = address if isinstance(address, tuple) else (address, None)
        ssock = socks.socksocket()
        # 目标域名交给代理解析（rdns=True）：避免本地 getaddrinfo 选中目标的 IPv6，
        # 而代理（如 Clash）走不了 IPv6 → 隧道建了却不通数据（TLS EOF / 连接被关）。
        # PySocks≥1.7 签名 set_proxy(type, addr, port, rdns, username, password)；旧版用 proxy_rdns。
        try:
            ssock.set_proxy(socks.PROXY_TYPE_SOCKS5, phost, pport,
                            rdns=True, username=puser, password=ppass)
        except TypeError:
            ssock.set_proxy(socks.PROXY_TYPE_SOCKS5, phost, pport,
                           proxy_rdns=True, proxy_username=puser,
                           proxy_password=ppass)
        ssock.connect((host, port))
        return ssock

    socket.create_connection = _socks_create


def _socks_uninstall() -> None:
    global _ORIG_CREATE_CONNECTION
    socket.create_connection = _ORIG_CREATE_CONNECTION
    _SOCKS_GUARD.release()


_PROXY_TEST_MAX_BYTES = 8192
_PROXY_TEST_IP_RE = re.compile(r"^\s*(\d{1,3}(?:\.\d{1,3}){3})\s*$")


def _classify_proxy_error(reason: str) -> str:
    low = (reason or "").lower()
    if "refused" in low:
        return "refused"
    if "timed out" in low or "timeout" in low:
        return "timeout"
    if any(k in low for k in ("name or service", "getaddrinfo", "name resolution",
                              "gaierror", "unknown host", "nodename", "resolve")):
        return "dns"
    if "unreachable" in low:
        return "unreachable"
    return "error"


def test_proxy_request(spec: dict, target: str, timeout: float = 15.0) -> dict:
    """经指定代理对 target 发一次 http_request（http 或 socks5），返回诊断结果。

    供「请求代理」卡片保存前测试：确认代理可达并显示出口 IP。
    返回 {ok, status, ms, final_url, bytes, exit_ip, error, error_kind}。"""
    host = str((spec or {}).get("host") or "").strip()
    try:
        port = int((spec or {}).get("port") or 0)
    except (TypeError, ValueError):
        port = 0
    if not host:
        return {"ok": False, "error": "未填写代理主机", "error_kind": "bad_input"}
    if not (1 <= port <= 65535):
        return {"ok": False, "error": "代理端口非法（需 1-65535）", "error_kind": "bad_input"}
    url = str(target or "").strip()
    if not url:
        return {"ok": False, "error": "未填写测试站点", "error_kind": "bad_input"}
    if "://" not in url:
        url = f"https://{url}"
    use_socks = str((spec or {}).get("protocol") or "http").lower() in ("socks5", "socks4")

    status = 0
    body = b""
    final_url = url
    ok = False
    error = ""
    error_kind = "error"
    t0 = time.perf_counter()
    if use_socks:
        _socks_install(spec)
    try:
        if use_socks:
            handlers = [urllib.request.ProxyHandler({}), _SafeRedirectHandler()]
        else:
            user = str((spec or {}).get("username") or "").strip()
            pwd = str((spec or {}).get("password") or "")
            cred = f"{user}:{pwd}@" if user else ""
            pxurl = f"http://{cred}{host}:{port}"
            handlers = [urllib.request.ProxyHandler(
                {"http": pxurl, "https": pxurl}), _SafeRedirectHandler()]
        opener = urllib.request.build_opener(*handlers)
        req = urllib.request.Request(url)
        try:
            resp = opener.open(req, timeout=timeout)
            status = int(resp.getcode() or 0)
            body = resp.read(_PROXY_TEST_MAX_BYTES)
            final_url = str(resp.geturl() or url)
            ok = status < 400
            error = "" if ok else f"HTTP {status}"
            error_kind = "" if ok else "http_status"
        except urllib.error.HTTPError as e:
            status = int(e.code or 0)
            body = e.read(4096) if hasattr(e, "read") else b""
            ok = status < 400
            if status == 407:
                error_kind, error = "auth", "代理认证失败（407）"
            elif ok:
                error_kind, error = "", ""
            else:
                error_kind, error = "http_status", f"HTTP {status}"
        finally:
            try:
                resp.close()
            except Exception:  # noqa: BLE001
                pass
    except urllib.error.URLError as e:
        reason = str(getattr(e, "reason", e))
        error_kind = _classify_proxy_error(reason)
        error = f"连接失败：{reason}"
    except Exception as e:  # noqa: BLE001
        error_kind = "error"
        error = str(e)
    finally:
        if use_socks:
            _socks_uninstall()
    ms = int((time.perf_counter() - t0) * 1000)
    exit_ip = None
    m = _PROXY_TEST_IP_RE.match(body.decode("utf-8", "replace"))
    if m:
        exit_ip = m.group(1)
    return {"ok": ok, "status": status, "ms": ms, "final_url": final_url,
            "bytes": len(body), "exit_ip": exit_ip, "error": error,
            "error_kind": error_kind}


def _builtin_http_request(args: dict, remaining: float, cancel_event,
                          root: Path, proxy_spec=None) -> dict:
    url, method, headers, data = _http_request_args(args)
    timeout = max(1.0, min(
        _float_or(args.get("timeout"), _HTTP_TIMEOUT_DEFAULT),
        _HTTP_TIMEOUT_MAX, max(0.1, float(remaining))))
    if cancel_event is not None and cancel_event.is_set():
        raise AgentError("NODE_CANCELLED", "Agent 节点已取消")
    request = urllib.request.Request(url, data=data, headers=headers,
                                     method=method)
    proxy = _resolve_http_proxy(args, proxy_spec)
    use_socks = bool(proxy) and proxy[0] == "socks5"
    socks_spec = proxy[1] if use_socks else None
    if proxy and not use_socks:
        pxurl = proxy[1]
        handlers = [urllib.request.ProxyHandler(
            {"http": pxurl, "https": pxurl}), _SafeRedirectHandler()]
    else:
        # 直连 / socks5：显式置空 ProxyHandler 屏蔽环境变量代理；
        # socks5 的实际路线由 socket 层临时挂 PySocks（下方 try/finally 包裹）
        handlers = [urllib.request.ProxyHandler({}), _SafeRedirectHandler()]
    opener = urllib.request.build_opener(*handlers)
    if use_socks:
        _socks_install(socks_spec)
    try:
        try:
            resp = opener.open(request, timeout=timeout)
            status = int(resp.getcode() or 0)
        except urllib.error.HTTPError as e:
            resp = e
            status = int(e.code or 0)
        except (urllib.error.URLError, ValueError) as e:
            reason = getattr(e, "reason", e)
            raise RuntimeError(f"HTTP 请求失败：{reason}") from None
        try:
            headers_out = {str(k).lower(): str(v)
                           for k, v in (resp.headers or {}).items()}
            content_type = headers_out.get("content-type", "")
            ctype = content_type.split(";", 1)[0].strip().lower()
            charset = "utf-8"
            match = re.search(r"charset=([\w.-]+)", content_type, re.I)
            if match:
                charset = match.group(1)
            chunks: list = []
            total = 0
            truncated = False
            try:
                while True:
                    if cancel_event is not None and cancel_event.is_set():
                        raise AgentError("NODE_CANCELLED", "Agent 节点已取消")
                    chunk = resp.read(65536)
                    if not chunk:
                        break
                    if total + len(chunk) > _HTTP_MAX_BYTES:
                        keep = max(0, _HTTP_MAX_BYTES - total)
                        if keep:
                            chunks.append(chunk[:keep])
                        truncated = True
                        break
                    chunks.append(chunk)
                    total += len(chunk)
            except (TimeoutError, socket.timeout):
                raise RuntimeError(f"HTTP 请求超时（{timeout:g}s）") from None
            except OSError as e:
                raise RuntimeError(f"HTTP 读取失败：{e}") from None
            raw = b"".join(chunks)
            final_url = str(resp.geturl() or url)
        finally:
            try:
                resp.close()
            except Exception:  # noqa: BLE001
                pass
    finally:
        if use_socks:
            _socks_uninstall()
    result = {
        "status": status,
        "ok": 200 <= status < 400,
        "final_url": final_url,
        "content_type": ctype,
        "headers": headers_out,
        "truncated": truncated,
    }
    if method == "HEAD" or not raw:
        result["body"] = ""
        return result
    if _http_is_text(ctype, raw):
        try:
            text = raw.decode(charset, "replace")
        except LookupError:
            text = raw.decode("utf-8", "replace")
        if ctype == "text/html":
            # 原始 HTML 标记会占满工具结果截断上限且模型难读；抽成正文文本再截断
            result["body_format"] = "html_text"
            result["body"] = _html_to_text(text)
        else:
            result["body"] = text
        return result
    saved_path, relative = _http_save_binary(raw, final_url, root)
    result["saved_path"] = saved_path
    result["relative_path"] = relative
    result["size"] = len(raw)
    return result


def _builtin_save_memory(args: dict, data: dict) -> dict:
    """覆盖保存 Agent 记忆（memory_service 统一落盘；上限由其校验）。"""
    scope = str(args.get("scope") or "agent").strip()
    text = str(args.get("text") or "")
    agent_id = ""
    if scope == "agent":
        agent_id = str((data or {}).get("memory_agent_id") or "").strip()
        if not agent_id:
            raise RuntimeError(
                "当前上下文没有可用的 Agent 专属记忆（全局 Agent 对话中 scope=agent 自动绑定该 Agent；"
                "工作流节点上下文请使用 scope=global）")
    try:
        entry = memory_service.save_text(scope, agent_id, text)
    except memory_service.MemoryError as e:
        raise RuntimeError(e.message or e.code) from None
    return {"ok": True, "scope": entry["scope"], "chars": entry["chars"]}


def _run_builtin_tool(entry: dict, args: dict, remaining: float, cancel_event, root: Path,
                      data: dict | None = None, extra_roots=()):
    name = entry["builtin"]
    if name == "run_command":
        return _builtin_run_command(args, remaining, cancel_event, root, extra_roots)
    if name == "read_file":
        return _builtin_read_file(args, root, extra_roots)
    if name == "write_file":
        return _builtin_write_file(args, root, extra_roots)
    if name == "list_files":
        return _builtin_list_files(args, root, extra_roots)
    if name == "pick_file":
        return _builtin_pick_file(args, root)
    if name == "http_request":
        return _builtin_http_request(args, remaining, cancel_event, root,
                                     proxy_spec=_global_proxy_spec())
    if name == "save_memory":
        return _builtin_save_memory(args, data)
    if name == "ask_user":
        # 反问工具：正常路径由 agent_chat_service 的 before_tool 钩子拦截处理；
        # 若走到此分支（如工作流节点直用 run_agent 的无钩子路径），
        # 返回错误 observation 提示当前上下文无法与用户交互，防止崩溃
        return {"error": "当前上下文无法与用户交互（仅全局 Agent 对话支持反问）"}
    if name == "interrupt":
        # 任意步骤暂停：正常路径由 agent_chat_service 的 before_tool 钩子拦截处理；
        # 无钩子路径（工作流节点直用）无法与用户交互，按「未暂停」返回
        return {"resumed": True, "note": "当前上下文无用户交互通道，未暂停，直接继续"}
    raise RuntimeError(f"未知内置工具：{name}")


def _wrap_browser_script(script: str) -> str:
    """把含顶层 return 的脚本包进自执行函数。

    CoreWebView2.ExecuteScriptAsync 以脚本（而非函数体）求值，顶层 return 属于语法错误，
    会产生一个恒为 null 的结果，模型误以为执行成功而反复重试。此处自动包裹，兼容两种写法。
    """
    text = str(script or "").strip()
    if not text:
        return text
    # 已经是函数/自执行表达式，保持原样
    if text.startswith("(function") or text.startswith("(()") or text.startswith(
            "(async") or text.startswith("function "):
        return text
    # 存在顶层 return（行首出现 return）时包进 IIFE
    if re.search(r"(?m)^\s*return\b", text):
        return f"(() => {{\n{text}\n}})()"
    return text


def _clamp_subagent_timeout(tool_timeout: float, configured) -> float:
    """子 Agent 超时：受父级剩余时间与配置共同约束，并加上单次上限。"""
    value = _float_or(configured, float(tool_timeout))
    return min(float(tool_timeout), value, _SUBAGENT_TIMEOUT_MAX)


def _screenshot_image_part(path, max_width: int = 1024, max_kb: int = 256):
    """把截图压成小体积 JPEG data-url（供视觉模型看页面，控制 token 成本）。

    宽度 ≤max_width、质量 80/60/45 逐级降档，45 仍超限再降到 768 宽；
    任何异常（Pillow 缺失 / 文件不可读）返回 None，调用方回退为纯路径语义。"""
    import base64
    import io
    try:
        from PIL import Image
        img = Image.open(Path(path)).convert("RGB")
        if img.width > max_width:
            ratio = max_width / img.width
            img = img.resize((max_width, max(1, int(img.height * ratio))),
                             Image.LANCZOS)
        data = b""
        for quality in (80, 60, 45):
            buf = io.BytesIO()
            img.save(buf, format="JPEG", quality=quality)
            data = buf.getvalue()
            if len(data) <= max_kb * 1024:
                break
        if len(data) > max_kb * 1024:
            small_w = min(768, img.width)
            buf = io.BytesIO()
            img.resize((small_w, max(1, int(img.height * small_w / img.width))),
                       Image.LANCZOS).save(buf, format="JPEG", quality=45)
            data = buf.getvalue()
        return f"data:image/jpeg;base64,{base64.b64encode(data).decode('ascii')}"
    except Exception:  # noqa: BLE001 —— 视觉回传失败不得影响截图工具本身
        return None


def _tool_observation_content(entry: dict, result, observation: str,
                              vision_enabled: bool) -> "str | list":
    """tool observation 的 messages content：

    视觉模型 + 图像来源工具（页面截图 / 用户选中的图片文件）→ 文本 + 压缩图像 part
    （列表 content），让模型"看见"图像；
    其余（非视觉模型 / 图像压缩失败）保持纯文本 observation。
    端点不支持 tool 消息带图时该轮模型调用会失败并中止本轮，下一轮由模型能力
    开关（vision）决定重试，无需 run 内降级状态。"""
    result_dict = result if isinstance(result, dict) else None
    image_path = ""
    if result_dict:
        if entry.get("kind") == "browser" and entry.get("browser") == "browser_screenshot":
            image_path = str(result_dict.get("path") or "")
        elif (entry.get("kind") == "computer"
              and entry.get("computer") == "computer_screenshot"):
            image_path = str(result_dict.get("path") or "")
        elif (entry.get("kind") == "builtin" and entry.get("builtin") == "pick_file"
              and str(result_dict.get("kind") or "") == "image"):
            image_path = str(result_dict.get("path") or "")
    if vision_enabled and image_path:
        part_url = _screenshot_image_part(image_path)
        if part_url:
            return [
                {"type": "text", "text": observation},
                {"type": "image_url", "image_url": {"url": part_url}},
            ]
    return observation


def _light_browser_timeout(args: dict, remaining: float) -> float:
    """轻量 / 探测类浏览器工具超时：读模型传入的 timeout（缺省 30s），
    钳位到 [1, _BROWSER_TOOL_TIMEOUT_MAX=120]，再按 Agent 剩余时间收敛。"""
    limit = _float_or(args.get("timeout"), _BROWSER_TOOL_TIMEOUT_DEFAULT)
    limit = max(1.0, min(limit, _BROWSER_TOOL_TIMEOUT_MAX))
    return min(remaining, limit)


def _run_browser_fanout(tab_id: str, urls: list, mode: str, selector: str,
                        timeout: float, cancel_event) -> list:
    """浏览器运行时 fan-out：每个 URL 用独立隐藏会话（tab 加 #fan{i} 后缀）并发加载，
    互不串扰；单个 URL 失败只记录该项错误，全部完成后释放各自会话。
    返回与 urls 同序的 [{url, title, text/screenshot} | {url, error}]。"""
    from concurrent.futures import ThreadPoolExecutor

    def _one(pair):
        idx, url = pair
        fan_tab = f"{tab_id}#fan{idx}"
        try:
            browser_automation.ensure_session(fan_tab, url)
            info = browser_automation.navigate(
                fan_tab, url, timeout=timeout, cancel_event=cancel_event)
            title = str((info or {}).get("title") or "")
            if mode == "screenshot":
                import tempfile as _tf
                shot_path = (Path(_tf.gettempdir())
                             / f"fanout_{idx}_{uuid.uuid4().hex[:6]}.png")
                browser_automation.screenshot(
                    fan_tab, str(shot_path), timeout=timeout,
                    full_page=False, cancel_event=cancel_event)
                return {"url": url, "title": title, "screenshot": str(shot_path)}
            res = browser_automation.extract(
                fan_tab, selector or "body",
                "html" if mode == "html" else "text", timeout=timeout)
            return {"url": url, "title": title,
                    "text": str((res or {}).get("value") or "")[:4000]}
        except Exception as e:  # noqa: BLE001 —— 单项失败不阻塞其它 URL
            return {"url": url, "error": str(getattr(e, "message", "") or e) or "抓取失败"}
        finally:
            try:
                browser_automation.release_session(fan_tab)
            except Exception:  # noqa: BLE001
                pass

    with ThreadPoolExecutor(max_workers=min(len(urls), 4)) as pool:
        return list(pool.map(_one, list(enumerate(urls))))


def _run_browser_tool(browser_name: str, args: dict, remaining: float,
                      cancel_event, tab_id: str, ctx: dict):
    """执行浏览器工具；错误抛异常，由上层转成 error observation。"""
    if not tab_id:
        raise RuntimeError("浏览器会话未初始化（未传入 tab_id）")
    if browser_name == "browser_open":
        url = _require_str(args, "url")
        browser_automation.ensure_session(tab_id, url)
        # 重操作：首屏加载固定 300s 上限（不读模型 timeout）
        timeout = min(remaining, _BROWSER_HEAVY_TIMEOUT_MAX)
        info = browser_automation.navigate(
            tab_id, url, timeout=timeout, cancel_event=cancel_event)
        info = info if isinstance(info, dict) else {}
        return {"url": str(info.get("url") or url),
                "title": str(info.get("title") or "")}
    if browser_name == "browser_close":
        # 释放宿主即回收 WebView2 内存；profile 目录不动，登录态（Cookie）保留。
        # release_session 内部走 close()，对不存在的会话是幂等 no-op。
        browser_automation.release_session(tab_id)
        return {"ok": True, "tab_id": tab_id,
                "note": "页面与宿主已释放（内存回收），登录态保留在 profile 中；"
                        "再次 browser_open 会复用 Cookie，但页面是全新的，需重新导航"}
    if browser_name == "browser_fanout":
        raw_urls = args.get("urls")
        urls = [str(u).strip() for u in (raw_urls if isinstance(raw_urls, list) else [])
                if str(u).strip()][:8]
        if not urls:
            raise RuntimeError("browser_fanout 需要 urls 列表（1-8 个）")
        mode = str(args.get("mode") or "text").strip().lower()
        if mode not in ("text", "html", "screenshot"):
            mode = "text"
        selector = str(args.get("selector") or "").strip()
        timeout = min(remaining, min(_float_or(args.get("timeout"), 60.0),
                                     _BROWSER_HEAVY_TIMEOUT_MAX))
        results = _run_browser_fanout(tab_id, urls, mode, selector, timeout, cancel_event)
        return {"count": len(results), "mode": mode, "results": results,
                "note": "已并发抓取全部 URL 并释放各自会话；逐项含 url 与 text/screenshot/error"}
    if browser_name == "browser_wait":
        selector = _require_str(args, "selector")
        visible = args.get("visible")
        visible = True if visible is None else bool(visible)
        # 模型可指定等待时长（默认 30s / 上限 120s），再按 Agent 剩余时间钳位；
        # 等不到就快速失败（ELEMENT_TIMEOUT），让模型换策略而非空转烧预算
        timeout = _light_browser_timeout(args, remaining)
        browser_automation.wait_element(
            tab_id, selector, timeout=timeout, visible=visible,
            cancel_event=cancel_event)
        result = {"found": True, "selector": selector, "timeout": timeout}
        try:
            diag = browser_automation.eval_js(
                tab_id,
                "(() => ({ url: location.href, title: document.title, ready: document.readyState }))()",
                timeout=5)
            if isinstance(diag, dict):
                result["url"] = str(diag.get("url") or "")
                result["title"] = str(diag.get("title") or "")[:200]
                result["readyState"] = str(diag.get("ready") or "")
        except Exception:
            pass  # 诊断失败静默降级，不阻断 Agent 循环
        return result
    if browser_name == "browser_click":
        timeout = _light_browser_timeout(args, remaining)
        # 坐标模式：x/y 同时提供时走 CDP 视口坐标点击，绕过（可能不可靠的）选择器
        xy = None
        raw_x, raw_y = args.get("x"), args.get("y")
        if raw_x not in (None, "") and raw_y not in (None, ""):
            try:
                xy = (float(raw_x), float(raw_y))
            except (TypeError, ValueError):
                xy = None
        if xy is not None:
            browser_automation.click(
                tab_id, "", use_cdp=True, timeout=timeout,
                cancel_event=cancel_event, xy=xy)
            return {"ok": True, "x": xy[0], "y": xy[1], "mode": "cdp"}
        selector = _require_str(args, "selector")
        # 单工具超时：避免非匹配选择器在剩余全部时间内空轮询挂起
        browser_automation.click(
            tab_id, selector, use_cdp=bool(args.get("use_cdp", False)),
            timeout=timeout, cancel_event=cancel_event)
        return {"ok": True}
    if browser_name == "browser_input":
        selector = _require_str(args, "selector")
        text = args.get("text")
        timeout = _light_browser_timeout(args, remaining)
        browser_automation.type_text(
            tab_id, selector, "" if text is None else str(text),
            timeout=timeout, cancel_event=cancel_event)
        return {"ok": True}
    if browser_name == "browser_extract":
        selector = _require_str(args, "selector")
        mode = str(args.get("mode") or "text").strip().lower()
        attr = str(args.get("attr") or "").strip()
        in_iframes = bool(args.get("in_iframes", False))
        # 轻量工具超时：默认 30s / 上限 120s，避免非匹配选择器长时间挂起
        timeout = _light_browser_timeout(args, remaining)
        result = browser_automation.extract(
            tab_id, selector, mode=mode, attr=attr, timeout=timeout,
            in_iframes=in_iframes)
        value = result.get("value") if isinstance(result, dict) else result
        out = {"value": value}
        if isinstance(result, dict) and result.get("rect"):
            out["rect"] = result["rect"]
            out["note"] = ("rect 为视口 CSS 像素包围盒；可用其中心点作为 browser_click "
                           "的 x/y 坐标点击入参（页面滚动后需重新提取）")
        return out
    if browser_name == "browser_js":
        script = _require_str(args, "script")
        timeout = _light_browser_timeout(args, remaining)
        value = browser_automation.eval_js(
            tab_id, _wrap_browser_script(script), timeout=timeout)
        if value is None:
            return {
                "result": None,
                "note": "脚本执行完成但没有返回值；若需 return，请写成自执行函数："
                        "(() => { ... return x; })()",
            }
        return {"result": value}
    if browser_name == "browser_screenshot":
        if ctx.get("workflow_id"):
            rel = (Path("data") / "workflows" / "screenshots"
                   / _safe_segment(ctx.get("workflow_id"))
                   / _safe_segment(ctx.get("run_id"))
                   / f"agent-{int(ctx.get('step_no') or 1)}.png")
        elif ctx.get("agent_id"):
            # 全局 Agent（聊天）截图：按 agent id + 请求 id 归档到独立目录，
            # 不污染工作流截图树；request 缺失时兜底 unknown
            rel = (Path("data") / "agents" / "screenshots"
                   / _safe_segment(ctx.get("agent_id"))
                   / _safe_segment(ctx.get("request_id"))
                   / f"agent-{int(ctx.get('step_no') or 1)}.png")
        else:
            # 无任何身份上下文时保留旧路径（兼容既有 unknown/unknown 约定）
            rel = (Path("data") / "workflows" / "screenshots" / "unknown"
                   / "unknown"
                   / f"agent-{int(ctx.get('step_no') or 1)}.png")
        target = workflow_service.project_root() / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        # 重操作：截图（CDP 捕获）固定 300s 上限（不读模型 timeout）
        timeout = min(remaining, _BROWSER_HEAVY_TIMEOUT_MAX)
        browser_automation.screenshot(
            tab_id, str(target), timeout=timeout,
            full_page=bool(args.get("full_page", False)),
            cancel_event=cancel_event)
        return {
            "path": str(target),
            "relative_path": rel.as_posix(),
            "filename": target.name,
            "note": "截图已保存到绝对路径，可直接使用，无需搜索文件",
        }
    if browser_name == "browser_pick":
        query = str(args.get("query") or "").strip()
        timeout = _light_browser_timeout(args, remaining)
        items = browser_automation.pick_elements(tab_id, query, timeout=timeout)
        return {
            "count": len(items),
            "items": items,
            "note": ("i 为编号，x/y 为元素中心点（视口 CSS 像素）："
                     "用 browser_click 传对应 x/y 即可点击；"
                     "query 未命中时换关键词或留空查看视口内全部可点击元素"),
        }
    if browser_name == "browser_upload_file":
        selector = _require_str(args, "selector")
        path = _require_str(args, "path")
        timeout = _light_browser_timeout(args, remaining)
        out = browser_automation.upload_file(
            tab_id, selector, path, timeout=timeout, cancel_event=cancel_event)
        out["note"] = ("文件已注入该 file input 并触发 change；"
                       "若页面未反应，可能选择器未指向真正的 <input type=file>，"
                       "或用 browser_screenshot 观察后调整 selector 重试")
        return out
    if browser_name == "browser_set_clipboard":
        timeout = _light_browser_timeout(args, remaining)
        text = str(args.get("text") or "")
        html = str(args.get("html") or "")
        focus_selector = str(args.get("focus_selector") or "")
        paste = bool(args.get("paste", True))
        out = browser_automation.set_clipboard(
            tab_id, text=text, html=html, focus_selector=focus_selector,
            paste=paste, timeout=timeout, cancel_event=cancel_event)
        out["note"] = ("内容已写入系统剪贴板"
                       + ("并模拟 Ctrl+V 粘贴" if paste else "（未粘贴，仅写入剪贴板）")
                       + "；若富文本未生效，用 browser_screenshot 观察或改用 browser_input")
        return out
    raise RuntimeError(f"未知浏览器工具：{browser_name}")


def _run_plugin_tool(entry: dict, args: dict, remaining: float, cancel_event):
    merged = dict(args) if isinstance(args, dict) else {}
    for key, value in (entry.get("defaults") or {}).items():
        if merged.get(key) in (None, ""):
            merged[key] = value
    return plugin_service.run_plugin(
        entry["plugin_id"], entry["tool"], merged,
        timeout=remaining, cancel_event=cancel_event)


def _normalize_mcp_result(result: dict):
    """把 MCP tools/call 结果压缩为模型易读的内容。"""
    if not isinstance(result, dict):
        return result
    content = result.get("content")
    texts = []
    if isinstance(content, list):
        for item in content:
            if isinstance(item, dict) and item.get("type") == "text":
                texts.append(str(item.get("text") or ""))
            elif isinstance(item, dict) and item.get("type") == "resource":
                resource = item.get("resource")
                if isinstance(resource, dict) and resource.get("text"):
                    texts.append(str(resource["text"]))
    structured = result.get("structuredContent")
    if texts and structured is None:
        return "\n".join(texts)
    normalized = {}
    if texts:
        normalized["text"] = "\n".join(texts)
    if structured is not None:
        normalized["structured"] = structured
    if not normalized:
        return result
    return normalized


def _run_computer_tool(entry: dict, args: dict, cancel_event) -> dict:
    """执行桌面 computer use 工具；ComputerUseError 与通用异常转为 error dict 观测。

    NODE_CANCELLED 需透传（抛 AgentError），其他异常转 observation error dict，
    不阻塞 Agent 主循环。
    """
    from . import computer_use
    computer_name = entry.get("computer") or ""
    merged = dict(args) if isinstance(args, dict) else {}
    try:
        if computer_name == "computer_screenshot":
            result = computer_use.screenshot()
        elif computer_name == "computer_click":
            x = int(merged.get("x", 0))
            y = int(merged.get("y", 0))
            button = str(merged.get("button") or "left")
            clicks = int(merged.get("clicks") or 1)
            result = computer_use.click(x, y, button=button, clicks=clicks)
        elif computer_name == "computer_move":
            x = int(merged.get("x", 0))
            y = int(merged.get("y", 0))
            result = computer_use.move(x, y)
        elif computer_name == "computer_type":
            text = str(merged.get("text") or "")
            result = computer_use.type_text(text)
        elif computer_name == "computer_key":
            combo = str(merged.get("key") or "")
            result = computer_use.key(combo)
        elif computer_name == "computer_scroll":
            x = int(merged.get("x", 0))
            y = int(merged.get("y", 0))
            dx = int(merged.get("dx") or 0)
            dy = int(merged.get("dy") or 0)
            result = computer_use.scroll(x, y, dx=dx, dy=dy)
        else:
            raise RuntimeError(f"未知桌面操作工具：{computer_name}")
        # 执行前检查取消（在快速操作返回前）
        if cancel_event is not None and cancel_event.is_set():
            raise AgentError("NODE_CANCELLED", "Agent 节点已取消")
        return result
    except AgentError as e:
        # NODE_CANCELLED 透传
        raise
    except computer_use.ComputerUseError as e:
        return {"ok": False, "error": e.code, "message": e.message}
    except Exception as e:  # noqa: BLE001 —— 通用异常转 observation
        return {"ok": False, "error": "COMPUTER_USE_ERROR", "message": str(e)}


def _run_mcp_tool(entry: dict, args: dict, remaining: float, clients: dict):
    client = clients.get(entry["server_id"])
    if client is None:
        raise RuntimeError(f"MCP 服务未连接：{entry['server_id']}")
    merged = dict(args) if isinstance(args, dict) else {}
    for key, value in (entry.get("defaults") or {}).items():
        if merged.get(key) in (None, ""):
            merged[key] = value
    result = client.call_tool(entry["tool"], merged, timeout=remaining)
    if isinstance(result, dict) and result.get("isError"):
        content = result.get("content")
        text = ""
        if isinstance(content, list):
            text = " ".join(str(item.get("text") or "") for item in content
                            if isinstance(item, dict))
        raise RuntimeError(text.strip() or f"MCP 工具执行失败：{entry['tool']}")
    return _normalize_mcp_result(result)


def _run_knowledge_tool(entry: dict, args: dict) -> dict:
    result = knowledge_service.search(
        entry["paths"], str(args.get("query") or ""),
        top_k=args.get("top_k", 5))
    results = result.get("results") if isinstance(result, dict) else None
    if isinstance(results, list):
        # knowledge_service 返回的是项目根相对路径；Agent 统一拿到绝对路径
        base = knowledge_service._PROJECT_ROOT
        for item in results:
            if not isinstance(item, dict):
                continue
            raw = str(item.get("path") or "").strip()
            if not raw:
                continue
            path = Path(raw)
            if not path.is_absolute():
                path = base / path
            item["relative_path"] = raw
            item["path"] = str(path)
    return result


def _run_knowledge_write_tool(entry: dict, args: dict) -> dict:
    bases = entry.get("bases") or []
    base_id = str(args.get("base_id") or "").strip()
    if not base_id and len(bases) == 1:
        base_id = str(bases[0].get("id") or "")
    if not base_id:
        raise RuntimeError("缺少参数 base_id")
    rel_path = str(args.get("path") or "").strip()
    if not rel_path:
        raise RuntimeError("缺少参数 path")
    content = args.get("content")
    if not isinstance(content, str):
        content = json.dumps(content, ensure_ascii=False) if content is not None else ""
    return knowledge_service.agent_write_file(base_id, rel_path, content)


# ============================ 辅助 ============================

def _float_or(value, default: float) -> float:
    try:
        return float(value)
    except (TypeError, ValueError):
        return default


def _clamp_steps(value) -> int:
    """最大步数：默认 20，不设上限（仅保证至少 1 步）。"""
    try:
        number = int(float(value))
    except (TypeError, ValueError):
        number = _MAX_STEPS_DEFAULT
    return max(1, number)


def _serialize(value, limit: int = _TOOL_RESULT_LIMIT) -> str:
    """工具结果 JSON 序列化后截断，避免运行记录膨胀。"""
    try:
        text = json.dumps(value, ensure_ascii=False, default=str)
    except (TypeError, ValueError):
        text = str(value)
    if len(text) > limit:
        return text[:limit] + "…（已截断）"
    return text


def _merge_usage(acc: dict, usage) -> dict:
    if not isinstance(usage, dict):
        return acc
    for key, value in usage.items():
        if isinstance(value, bool):
            continue
        if isinstance(value, (int, float)):
            acc[key] = acc.get(key, 0) + value
        elif isinstance(value, dict):
            sub = acc.get(key)
            acc[key] = _merge_usage(sub if isinstance(sub, dict) else {}, value)
    return acc


def _parse_arguments(raw) -> tuple[dict, str]:
    """解析 tool_call.arguments；失败时返回 ({}, 错误文本)。"""
    if raw in (None, ""):
        return {}, ""
    if isinstance(raw, dict):
        return raw, ""
    try:
        value = json.loads(str(raw))
    except (json.JSONDecodeError, ValueError):
        return {}, f"工具参数不是合法 JSON：{str(raw)[:200]}"
    if not isinstance(value, dict):
        return {}, "工具参数必须是 JSON 对象"
    return value, ""


# ============================ 运行日志 ============================

_LOG_JSON_LIMIT = 2000


def default_log_path(workflow_id, run_id, node_id) -> Path:
    """Agent 运行日志路径：data/logs/agent/<工作流>/<运行>/<节点>.log。"""
    return (workflow_service.project_root() / "data" / "logs" / "agent"
            / _safe_segment(workflow_id or "default")
            / _safe_segment(run_id or "unknown")
            / f"{_safe_segment(node_id or 'agent')}.log")


def display_log_path(path) -> str:
    """日志路径转成相对项目根的可读路径（越界时退回原路径）。"""
    try:
        return Path(path).resolve().relative_to(
            workflow_service.project_root()).as_posix()
    except (OSError, ValueError):
        return str(path)


def _log_time() -> str:
    now = time.time()
    base = time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(now))
    return f"{base}.{int((now % 1) * 1000):03d}"


def _log_json(value, limit: int = _LOG_JSON_LIMIT) -> str:
    try:
        text = json.dumps(value, ensure_ascii=False, default=str, sort_keys=True)
    except (TypeError, ValueError):
        text = str(value)
    if len(text) > limit:
        return text[:limit] + "…（已截断）"
    return text


class _AgentLog:
    """Agent 运行日志：逐行追加并 flush，写失败不影响节点执行。"""

    def __init__(self, path, *, workflow_id="", run_id="", node_id=""):
        self.path = Path(path)
        self._prefix = (f"workflow={workflow_id or '-'} run={run_id or '-'} "
                        f"node={node_id or '-'}")
        self._lock = threading.Lock()
        self._fh = None
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            self._fh = open(self.path, "a", encoding="utf-8", newline="")
        except OSError:
            self._fh = None

    def write(self, record: dict) -> None:
        if self._fh is None:
            return
        parts = [_log_time(), f"[{record.get('event') or 'event'}]", self._prefix,
                 f"depth={record.get('depth', 0)}"]
        for key, value in record.items():
            if key in ("event", "depth"):
                continue
            parts.append(f"{key}={_log_json(value)}")
        line = " ".join(parts)
        with self._lock:
            if self._fh is None:
                return
            try:
                self._fh.write(line + "\n")
                self._fh.flush()
            except OSError:
                self._fh = None

    def close(self) -> None:
        with self._lock:
            if self._fh is not None:
                try:
                    self._fh.close()
                except OSError:
                    pass
                self._fh = None


# ============================ 主流程 ============================

def list_workspace(raw_path: str, limit: int = 500) -> dict:
    """列出 Agent 工作区文件（只读），供节点面板查看运行产物。"""
    text = str(raw_path or "").strip()
    if not text:
        raise AgentError("WORKSPACE_INVALID", "工作区目录不能为空")
    root = Path(text).expanduser()
    if not root.is_absolute():
        root = workflow_service.project_root() / root
    try:
        root = root.resolve()
    except OSError as e:
        raise AgentError("WORKSPACE_INVALID", f"工作区路径无效：{e}") from None
    if not root.is_dir():
        raise AgentError("WORKSPACE_INVALID", f"工作区不存在或不是目录：{text}")
    entries = []
    for item in root.rglob("*"):
        if len(entries) >= limit:
            break
        try:
            resolved = item.resolve()
            resolved.relative_to(root)
            stat = resolved.stat()
        except (OSError, ValueError):
            continue
        entries.append({
            "path": resolved.relative_to(root).as_posix(),
            "type": "dir" if resolved.is_dir() else "file",
            "size": stat.st_size if resolved.is_file() else 0,
            "mtime": int(stat.st_mtime),
        })
    entries.sort(key=lambda e: (e["type"] != "dir", e["path"].lower()))
    return {"path": str(root), "entries": entries, "truncated": len(entries) >= limit}


def _workspace_root(raw_path: str) -> Path:
    """解析只读预览用的工作区根（相对路径按项目根解析、符号链接归一；供 workspace.* 系列复用）。"""
    text = str(raw_path or "").strip()
    if not text:
        raise AgentError("WORKSPACE_INVALID", "工作区目录不能为空")
    root = Path(text).expanduser()
    if not root.is_absolute():
        root = workflow_service.project_root() / root
    try:
        root = root.resolve()
    except OSError as e:
        raise AgentError("WORKSPACE_INVALID", f"工作区路径无效：{e}") from None
    if not root.is_dir():
        raise AgentError("WORKSPACE_INVALID", f"工作区不存在或不是目录：{text}")
    return root


def read_workspace_file(root_path: str, relative_path: str,
                        max_bytes: int = 65536) -> dict:
    """只读读取工作区内单个文件，供前端预览文本/识别二进制。"""
    root = _workspace_root(root_path)

    limit = _int_arg(max_bytes, 65536, 1, 1_048_576)
    try:
        target = _resolve_workspace_path(relative_path, root, must_exist=True)
    except RuntimeError as e:
        raise AgentError("WORKSPACE_INVALID", str(e)) from None
    if not target.is_file():
        raise AgentError("WORKSPACE_INVALID", "目标不是文件")

    try:
        with target.open("rb") as f:
            raw = f.read(limit + 1)
        size = target.stat().st_size
    except OSError as e:
        raise AgentError("WORKSPACE_INVALID", f"文件读取失败：{e}") from None

    truncated = len(raw) > limit
    data = raw[:limit]
    binary = b"\x00" in raw
    if not binary:
        try:
            raw.decode("utf-8")
        except UnicodeDecodeError:
            binary = True
    result = {
        "path": str(target),
        "relative_path": _rel_path(target, root),
        "binary": binary,
        "size": size,
        "truncated": truncated,
    }
    if not binary:
        result["content"] = data.decode("utf-8", errors="replace")
    return result


# 可预览图片格式：扩展名（小写去点）→ MIME。svg 走文本通道（img 标签渲染 svg 存在脚本注入面，不放行）
_IMAGE_MIME = {
    "png": "image/png",
    "jpg": "image/jpeg",
    "jpeg": "image/jpeg",
    "gif": "image/gif",
    "webp": "image/webp",
    "bmp": "image/bmp",
}


def read_workspace_image(root_path: str, relative_path: str,
                         max_bytes: int = 4_194_304) -> dict:
    """读取工作区内图片文件返回 base64，供前端侧栏应用内预览。

    整文件读取（截断半个图是花屏）；超过 max_bytes（默认 4MB，上限 8MB）抛
    WORKSPACE_TOO_LARGE，由前端回退「用系统程序打开」空态。路径围栏复用
    _resolve_workspace_path（root 内 + 符号链接归一），与 workspace.read 同源。
    """
    root = _workspace_root(root_path)
    limit = _int_arg(max_bytes, 4_194_304, 1, 8_388_608)
    try:
        target = _resolve_workspace_path(relative_path, root, must_exist=True)
    except RuntimeError as e:
        raise AgentError("WORKSPACE_INVALID", str(e)) from None
    if not target.is_file():
        raise AgentError("WORKSPACE_INVALID", "目标不是文件")
    mime = _IMAGE_MIME.get(target.suffix.lstrip(".").lower())
    if not mime:
        raise AgentError("WORKSPACE_IMAGE_TYPE",
                         f"不支持的图片格式：{target.suffix.lstrip('.') or '未知'}")
    size = target.stat().st_size
    if size > limit:
        raise AgentError("WORKSPACE_TOO_LARGE",
                         f"文件 {size} 字节，超过图片预览上限 {limit} 字节")
    try:
        with target.open("rb") as f:
            raw = f.read()
    except OSError as e:
        raise AgentError("WORKSPACE_INVALID", f"文件读取失败：{e}") from None
    return {
        "path": str(target),
        "relative_path": _rel_path(target, root),
        "mime": mime,
        "size": size,
        "data": base64.b64encode(raw).decode("ascii"),
    }


# ============================ run_agent 四阶段状态机 ============================

class AgentPhase(str, Enum):
    """run_agent 状态机的四个显式阶段。"""

    THINKING = "thinking"
    TOOL = "tool"
    OBSERVE = "observe"
    TERMINATED = "terminated"


@dataclass(slots=True)
class AgentRunState:
    """一次 Agent 运行的完整状态（bootstrap 后填充，节点间通过 patch 传递）。"""

    # 标识与控制
    run_key: str = ""
    phase: AgentPhase = AgentPhase.THINKING
    round_no: int = 1
    max_steps: int = _MAX_STEPS_DEFAULT
    deadline: float = 0.0
    started_total: float = 0.0

    # 配置
    data: dict = field(default_factory=dict)
    model: str = ""
    base_url: str = ""
    api_key: str = ""
    temperature: float = _DEFAULT_TEMPERATURE
    max_tokens: int = _DEFAULT_MAX_TOKENS
    max_input_tokens: int = _DEFAULT_MAX_INPUT_TOKENS
    reasoning_effort: str = ""
    protocol: str = "chat_completions"
    workspace: Path | None = None
    skill_roots: list = field(default_factory=list)
    knowledge_paths: list = field(default_factory=list)

    # 工具表
    entries: list = field(default_factory=list)
    registry: dict = field(default_factory=dict)
    schemas: list = field(default_factory=list)

    # 回调与依赖
    chat_fn: Any = None
    call_chat: Any = None
    tool_runner: Any = None
    before_tool: Any = None
    mcp_factory: Any = None
    subagent_runner: Any = None
    event_fn: Any = None
    logger: Any = None
    owns_logger: bool = False
    agent_chat_sink: Any = None
    cancel_event: Any = None
    message_hook: Any = None

    # 透传上下文
    workflow_id: str = ""
    run_id: str = ""
    node_id: str = ""
    agent_id: str = ""
    request_id: str = ""
    depth: int = 0
    stack: tuple = ()
    tab_id: str = ""

    # 会话
    messages: list = field(default_factory=list)
    history: Any = None
    resume_messages: Any = None
    attachments: Any = None

    # 输出
    content: str = ""
    steps: list = field(default_factory=list)
    usage: dict = field(default_factory=dict)
    final_model: str = ""
    truncated: bool = False
    warnings: list = field(default_factory=list)

    # 阶段数据
    response: dict | None = None
    tool_calls: list = field(default_factory=list)
    assistant_message: dict = field(default_factory=dict)
    tool_outcomes: list = field(default_factory=list)
    termination: dict | None = None
    trace: list = field(default_factory=list)
    fanout_stats: dict = field(default_factory=dict)

    # 运行期附加（bootstrap 结果与闭包引用）
    stream: bool = False
    ctx: dict = field(default_factory=dict)
    vision_feedback: bool = False
    params_cfg: Any = None
    clients: dict = field(default_factory=dict)
    emit: Any = None
    emit_terminal: Any = None
    check_cancel: Any = None
    remaining: Any = None
    run_subagent: Any = None

    # thinking 阶段调试字段
    round_emitted: bool = False
    retries: int = 0
    thinking_duration_ms: int = 0

    # OTel 追踪内部字段（不进入外部结果/事件）
    otel_model_context: Any = None
    otel_tool_calls_count: int = 0
    otel_tool_errors_count: int = 0


def _prepare_agent_run(
    data, *, timeout: float = _DEFAULT_TOTAL_TIMEOUT,
    cancel_event=None, tab_id: str = "", workflow_id: str = "",
    run_id: str = "", node_id: str = "", agent_id: str = "",
    request_id: str = "", chat_fn=None, tool_runner=None,
    mcp_factory=None, depth: int = 0, stack: tuple = (),
    subagent_runner=None, log_path=None, event_fn=None,
    logger=None, history=None, attachments=None, stream: bool = False,
    before_tool=None, agent_chat_sink=None, resume_messages=None,
    message_hook=None,
) -> AgentRunState:
    """bootstrap：校验、工作区/知识库/工具表、system prompt、messages 与闭包准备。

    保持原 run_agent 准备阶段的事件、异常与清理语义不变，返回可直接驱动状态机的
    AgentRunState（含 emit/emit_terminal/check_cancel/remaining/run_subagent 闭包）。
    """
    owns_logger = False
    if logger is None and log_path:
        logger = _AgentLog(log_path, workflow_id=workflow_id,
                           run_id=run_id, node_id=node_id)
        owns_logger = True

    terminal_logged = False

    def _emit(event: str, **fields) -> None:
        record = {"event": event, "depth": int(depth), **fields}
        if stack and "subagent" not in record:
            record["subagent"] = stack[-1]
        if logger is not None and event != "model_delta":
            # token 增量频率太高，不逐条写 Agent 日志（最终 model_end 已记录长度）
            logger.write(record)
        if event_fn is not None:
            try:
                event_fn(dict(record))
            except Exception:
                pass

    def _emit_terminal(event: str, **fields) -> None:
        nonlocal terminal_logged
        if terminal_logged:
            return
        terminal_logged = True
        _emit(event, **fields)

    prompt = str(data.get("prompt") or "").strip()
    _emit("agent_start",
          model=str(data.get("model") or ""),
          base_url=str(data.get("base_url") or ""),
          prompt_chars=len(prompt),
          tools_count=(len(data.get("tools") or [])
                       if isinstance(data.get("tools"), list) else 0),
          max_steps=_clamp_steps(data.get("max_steps")),
          timeout=timeout,
          workspace=str(data.get("workspace") or ""))
    if not prompt and not (attachments if isinstance(attachments, list) else []) and not resume_messages:
        _emit_terminal("agent_error", code="NODE_AGENT_PROMPT_EMPTY",
                       message="Agent 节点未配置提示词")
        if owns_logger and logger is not None:
            logger.close()
        raise AgentError("NODE_AGENT_PROMPT_EMPTY", "Agent 节点未配置提示词")

    total_timeout = max(1.0, _float_or(timeout, _DEFAULT_TOTAL_TIMEOUT))
    deadline = time.monotonic() + total_timeout
    started_total = time.monotonic()
    try:
        workspace = _agent_workspace(data, workflow_id, node_id)
    except AgentError as e:
        _emit_terminal("agent_error", code=e.code, message=e.message)
        if owns_logger and logger is not None:
            logger.close()
        raise
    # 已挂载技能的安装目录：加入内置文件/命令工具的可访问范围，
    # 否则 Agent 只能看到工作区，无法运行技能目录里的脚本或写 .env。
    skill_roots: list[Path] = []
    for sid in _skill_ids(data.get("skills")):
        try:
            skill_roots.append(skill_service.skill_path(sid))
        except skill_service.SkillError:
            continue
    max_steps = _clamp_steps(data.get("max_steps"))
    model = str(data.get("model") or "")
    base_url = str(data.get("base_url") or "")
    api_key = str(data.get("api_key") or "")
    temperature = data.get("temperature")
    temperature = (_DEFAULT_TEMPERATURE if temperature in (None, "")
                   else _float_or(temperature, _DEFAULT_TEMPERATURE))
    max_tokens = data.get("max_tokens")
    max_tokens = (_DEFAULT_MAX_TOKENS if max_tokens in (None, "")
                  else max(1, int(_float_or(max_tokens, _DEFAULT_MAX_TOKENS))))
    max_input_tokens = data.get("max_input_tokens")
    max_input_tokens = (_DEFAULT_MAX_INPUT_TOKENS if max_input_tokens in (None, "")
                        else max(0, int(_float_or(max_input_tokens, 0))))
    reasoning_effort = str(data.get("reasoning_effort") or "")
    protocol = str(data.get("protocol") or "chat_completions").strip()

    def _check_cancel() -> None:
        if cancel_event is not None and cancel_event.is_set():
            _emit_terminal("cancelled", reason="cancel_event")
            raise AgentError("NODE_CANCELLED", "Agent 节点已取消")

    def _remaining() -> float:
        left = deadline - time.monotonic()
        if left <= 0:
            _emit_terminal("agent_error", code="NODE_TIMEOUT",
                           message="Agent 节点执行超时")
            raise AgentError("NODE_TIMEOUT", "Agent 节点执行超时")
        return left

    clients: dict = {}
    warnings: list = []

    def _close_prepare_resources() -> None:
        for client in clients.values():
            try:
                client.close()
            except Exception:  # noqa: BLE001 —— 关闭失败不影响节点结果
                pass
        if owns_logger and logger is not None:
            logger.close()

    try:
        knowledge_paths = _knowledge_paths(data.get("knowledge"))
        raw_base_ids = data.get("knowledge_bases")
        base_ids = [str(x) for x in (raw_base_ids if isinstance(raw_base_ids, list) else [])
                    if str(x or "").strip()]
        writable_bases: list = []
        if base_ids:
            try:
                knowledge_paths += knowledge_service.base_paths(base_ids)
                writable_bases = knowledge_service.writable_bases(base_ids)
            except knowledge_service.KnowledgeError as e:
                raise AgentError(e.code or "KNOWLEDGE_BASE_NOT_FOUND",
                                 e.message or str(e)) from None
        entries = _build_tools(
            data.get("tools"),
            knowledge_paths=knowledge_paths,
            knowledge_bases=writable_bases,
            skills=data.get("skills"),
            mcp_factory=mcp_factory,
            clients=clients,
            warnings=warnings,
            tool_params=data.get("tool_params"),
        )
        registry = {entry["name"]: entry for entry in entries}
        schemas = [entry["schema"] for entry in entries]
        call_chat = chat_fn or llm_service.chat_completion

        messages: list = _NotifyingList(message_hook)
        sys_text = str(data.get("system_prompt") or "").strip()
        skill_text = _skill_prompt(data.get("skills"))
        if skill_text:
            sys_text = f"{sys_text}\n\n{skill_text}".strip() if sys_text else skill_text
        if sys_text:
            messages.append({"role": "system", "content": sys_text})
        if resume_messages:
            # 断点续跑：以检查点消息（含本轮 user 与已完成的 assistant/tool）接上系统提示词
            for item in _repair_resume_tail(resume_messages):
                messages.append(item)
        else:
            # 会话历史只接受文本 user/assistant，避免外部注入 system/tool 消息
            for item in (history if isinstance(history, list) else [])[-40:]:
                if not isinstance(item, dict):
                    continue
                role = str(item.get("role") or "")
                content = item.get("content")
                if role not in ("user", "assistant"):
                    continue
                if not isinstance(content, str) or not content.strip():
                    continue
                messages.append({"role": role, "content": content})
            if attachments:
                user_content = llm_service.build_user_content(prompt, attachments)
            else:
                user_content = prompt
            messages.append({"role": "user", "content": user_content})

        def _append_system(text: str) -> None:
            if messages and messages[0]["role"] == "system":
                messages[0]["content"] = f"{messages[0]['content']}\n\n{text}"
            else:
                messages.insert(0, {"role": "system", "content": text})

        if entries:
            _append_system(
                "工具调用准则：需要查看文件、执行命令或操作网页时，必须真实调用对应工具，"
                "等待工具返回结果后再作答；严禁假装已调用工具、严禁编造或虚构命令输出、"
                "文件内容或执行结果。若某工具不可用或调用失败，请如实说明，"
                "不要伪造其结果。")
        if any(entry["kind"] == "builtin" for entry in entries):
            allowed_text = (f"当前工作区根目录：{workspace}\n"
                            "内置文件工具的 path 参数可传相对该目录的路径，或该目录内的绝对路径；"
                            "禁止访问工作区与已启用技能目录之外的路径。\n")
            if skill_roots:
                allowed_text += ("已启用技能的安装目录（可直接读取/写入/在其中执行命令）：\n"
                                 + "\n".join(f"- {p}" for p in skill_roots) + "\n")
            allowed_text += ("命令工具默认在工作区执行；操作技能目录时把 cwd 设为上面的技能目录，"
                             "或用绝对路径。工具返回绝对路径时，直接使用该路径，"
                             "不要做全盘递归搜索。")
            _append_system(allowed_text)

        kw_entries = [e for e in entries if e["kind"] == "knowledge_write"]
        if kw_entries or any(e["kind"] == "knowledge" for e in entries):
            lines = []
            if any(e["kind"] == "knowledge" for e in entries):
                lines.append("已挂载知识库：可用 knowledge_search 检索其中内容，"
                             "回答涉及知识库主题时先检索再作答。")
            if kw_entries:
                lines.append("需要沉淀新知识或更新知识库文件时，用 knowledge_write 写入"
                             "（path 为知识库根目录内的相对路径；"
                             "外部引用知识库只读，写入会失败）。")
                lines.append("可写知识库：" + "、".join(
                    f"{b.get('name') or b.get('id')}（ID：{b.get('id')}）"
                    for e in kw_entries for b in (e.get("bases") or [])))
            _append_system("\n".join(lines))

        subagent_entries = [entry for entry in entries if entry["kind"] == "subagent"]
        if subagent_entries:
            lines = []
            for entry in subagent_entries:
                cfg = entry.get("config") or {}
                desc = str(cfg.get("description") or cfg.get("name")
                           or entry["subagent_id"]).strip()
                if entry.get("agent_ref") and "（全局 Agent）" not in desc:
                    desc = f"{desc}（全局 Agent）"
                lines.append(f"- {entry['name']}：{desc}")
            _append_system(
                "可把可独立完成的子任务交给以下子 Agent（调用对应工具，并在 task "
                "中给出完整、自包含的任务与必要上下文）：\n" + "\n".join(lines))

        params_cfg = data.get("subagent_params")

        def _run_subagent(entry: dict, args: dict, tool_timeout: float) -> dict:
            """执行一次子 Agent 调用，返回摘要；usage 由调用方合并到父级。"""
            config = entry.get("config") if isinstance(entry.get("config"), dict) else {}
            sid = str(entry.get("subagent_id") or config.get("id") or "")
            task = str(args.get("task") or "").strip()
            if not task:
                raise RuntimeError("子 Agent 调用缺少 task 参数")
            if subagent_runner is not None:
                return subagent_runner(entry, args, tool_timeout)
            # 全局 Agent 引用：以独立会话/独立工作区执行，不使用一次性子 Agent 逻辑
            if entry.get("agent_ref"):
                ref_id = str(entry.get("subagent_id") or "")
                child_depth = int(depth) + 1
                if child_depth > _MAX_SUBAGENT_DEPTH:
                    raise RuntimeError(f"子 Agent 嵌套深度超过上限 {_MAX_SUBAGENT_DEPTH}")
                ref_key = f"agentref:{ref_id}"
                if ref_id == agent_id or ref_key in stack:
                    raise RuntimeError(f"检测到子 Agent 循环调用：{ref_id}")
                from . import agent_chat_service
                try:
                    result = agent_chat_service.chat(
                        ref_id, task, session_id="",
                        options={"mode": "auto", "unattended": True},
                        cancel_event=cancel_event,
                        event_sink=agent_chat_sink,
                    )
                except agent_chat_service.AgentChatError as e:
                    if e.code == "NODE_CANCELLED":
                        raise AgentError(
                            "NODE_CANCELLED", e.message or "全局 Agent 已取消") from None
                    raise RuntimeError(
                        e.message or str(e) or "全局 Agent 执行失败") from None
                if result.get("cancelled"):
                    raise AgentError("NODE_CANCELLED", "全局 Agent 已取消")
                return {
                    "content": str(result.get("reply") or ""),
                    "model": str(result.get("model") or ""),
                    "steps_count": len(result.get("steps") or []),
                    "truncated": bool(result.get("truncated")),
                    "usage": (result.get("usage")
                              if isinstance(result.get("usage"), dict) else {}),
                    "warnings": list(result.get("warnings") or []),
                    "agent_id": ref_id,
                    "session_id": str(result.get("session_id") or ""),
                }
            child_depth = int(depth) + 1
            if child_depth > _MAX_SUBAGENT_DEPTH:
                raise RuntimeError(f"子 Agent 嵌套深度超过上限 {_MAX_SUBAGENT_DEPTH}")
            if sid and sid in stack:
                raise RuntimeError(f"检测到子 Agent 循环调用：{sid}")

            overrides = (params_cfg.get(sid)
                         if isinstance(params_cfg, dict) else None)
            overrides = overrides if isinstance(overrides, dict) else {}

            def _pick(key: str, fallback=None):
                value = overrides.get(key)
                if value in (None, ""):
                    value = config.get(key)
                return fallback if value in (None, "") else value

            child_prompt = task
            base_prompt = str(config.get("prompt") or "").strip()
            if base_prompt:
                child_prompt = f"{base_prompt}\n\n{task}"
            append = str(overrides.get("prompt_append") or "").strip()
            if append:
                child_prompt = f"{child_prompt}\n\n{append}"

            if str(config.get("tools_mode") or "inherit").lower() == "custom":
                child_tools = list(config.get("tools") or [])
            else:
                child_tools = [
                    str(token) for token in (data.get("tools") or [])
                    if isinstance(token, str) and token.strip()
                    and not token.strip().startswith("subagent:")
                    and not token.strip().startswith("agentref:")]

            child_knowledge = (list(config.get("knowledge") or [])
                               or list(data.get("knowledge") or []))
            child_bases = (list(config.get("knowledge_bases") or [])
                           or list(data.get("knowledge_bases") or []))
            child_skills = (list(config.get("skills") or [])
                            or list(data.get("skills") or []))
            child_workspace = str(config.get("workspace") or "").strip() or str(workspace)

            child_params: dict = {}
            if isinstance(data.get("tool_params"), dict):
                child_params.update(data["tool_params"])
            if isinstance(config.get("tool_params"), dict):
                child_params.update(config["tool_params"])

            child_timeout = _clamp_subagent_timeout(
                float(tool_timeout), _pick("timeout", tool_timeout))
            child_data = {
                "prompt": child_prompt,
                "system_prompt": str(config.get("system_prompt") or ""),
                "model": _pick("model", model),
                "base_url": _pick("base_url", base_url),
                "api_key": _pick("api_key", api_key),
                "temperature": _pick("temperature", temperature),
                "max_tokens": _pick("max_tokens", max_tokens),
                "max_steps": _clamp_steps(_pick("max_steps")),
                "max_input_tokens": _pick("max_input_tokens",
                                          data.get("max_input_tokens")),
                "reasoning_effort": _pick("reasoning_effort",
                                          data.get("reasoning_effort")),
                "protocol": _pick("protocol", data.get("protocol")),
                "tools": child_tools,
                "tool_params": child_params,
                "knowledge": child_knowledge,
                "knowledge_bases": child_bases,
                "skills": child_skills,
                "workspace": child_workspace,
                "subagent_params": params_cfg if isinstance(params_cfg, dict) else {},
            }
            try:
                child = run_agent(
                    child_data,
                    timeout=child_timeout,
                    cancel_event=cancel_event,
                    tab_id=tab_id,
                    workflow_id=workflow_id,
                    run_id=run_id,
                    node_id=node_id,
                    agent_id=agent_id,
                    request_id=request_id,
                    chat_fn=chat_fn,
                    mcp_factory=mcp_factory,
                    depth=child_depth,
                    stack=tuple(stack) + (sid,),
                    subagent_runner=subagent_runner,
                    event_fn=event_fn,
                    logger=logger,
                    agent_chat_sink=agent_chat_sink,
                )
            except AgentError as e:
                # 取消必须向上传播，其余子 Agent 错误转成工具 observation
                if e.code == "NODE_CANCELLED":
                    raise
                raise RuntimeError(e.message or str(e) or "子 Agent 执行失败") from None
            except Exception as e:  # noqa: BLE001
                raise RuntimeError(f"子 Agent 执行失败：{e}") from None
            return {
                "content": str(child.get("content") or ""),
                "model": str(child.get("model") or ""),
                "steps_count": len(child.get("steps") or []),
                "truncated": bool(child.get("truncated")),
                "usage": child.get("usage") if isinstance(child.get("usage"), dict) else {},
                "warnings": list(child.get("warnings") or []),
            }

        steps: list = []
        usage: dict = {}
        content = ""
        final_model = model
        truncated = False
        ctx = {"workflow_id": workflow_id, "run_id": run_id,
               "agent_id": agent_id, "request_id": request_id}
        # 视觉回传（P2）：仅视觉模型开启（data["vision"]，如全局 Agent 对话）；
        # 截图工具结果附带压缩图像 part，让模型"看见"页面状态
        vision_feedback = bool(data.get("vision"))
    except AgentError as e:
        _emit_terminal("agent_error", code=e.code, message=e.message)
        _close_prepare_resources()
        raise
    except Exception as e:  # noqa: BLE001 —— 统一记录非预期异常
        _emit_terminal("agent_error", code="NODE_AGENT_FAILED", message=str(e))
        _close_prepare_resources()
        raise

    return AgentRunState(
        run_key=(f"{workflow_id or '-'}:{run_id or '-'}:{node_id or '-'}:"
                 f"{time.monotonic_ns()}"),
        phase=AgentPhase.THINKING,
        round_no=1,
        max_steps=max_steps,
        deadline=deadline,
        started_total=started_total,
        data=data,
        model=model,
        base_url=base_url,
        api_key=api_key,
        temperature=temperature,
        max_tokens=max_tokens,
        max_input_tokens=max_input_tokens,
        reasoning_effort=reasoning_effort,
        protocol=protocol,
        workspace=workspace,
        skill_roots=skill_roots,
        knowledge_paths=knowledge_paths,
        entries=entries,
        registry=registry,
        schemas=schemas,
        chat_fn=chat_fn,
        call_chat=call_chat,
        tool_runner=tool_runner,
        before_tool=before_tool,
        mcp_factory=mcp_factory,
        subagent_runner=subagent_runner,
        event_fn=event_fn,
        logger=logger,
        owns_logger=owns_logger,
        agent_chat_sink=agent_chat_sink,
        cancel_event=cancel_event,
        message_hook=message_hook,
        workflow_id=workflow_id,
        run_id=run_id,
        node_id=node_id,
        agent_id=agent_id,
        request_id=request_id,
        depth=depth,
        stack=stack,
        tab_id=tab_id,
        messages=messages,
        history=history,
        resume_messages=resume_messages,
        attachments=attachments,
        content=content,
        steps=steps,
        usage=usage,
        final_model=final_model,
        truncated=truncated,
        warnings=warnings,
        stream=stream,
        ctx=ctx,
        vision_feedback=vision_feedback,
        params_cfg=params_cfg,
        clients=clients,
        emit=_emit,
        emit_terminal=_emit_terminal,
        check_cancel=_check_cancel,
        remaining=_remaining,
        run_subagent=_run_subagent,
    )


def _node_thinking(state: AgentRunState) -> dict:
    """thinking 阶段：取消/超时检查、模型调用（含瞬态重试）、响应规范化与步骤追加。"""
    state.phase = AgentPhase.THINKING
    state.check_cancel()
    step_timeout = state.remaining()
    round_no = state.round_no
    started = time.monotonic()
    state.emit("round_start", round=round_no, model=state.model)
    # 本轮是否已流出过正文增量（流出后不再重试，避免内容重复）
    round_emitted = {"v": False}
    retry_count = 0

    def _on_delta_stream(text):
        round_emitted["v"] = True
        state.emit("model_delta", round=round_no, text=text)

    response = None
    for attempt in range(1, _LLM_RETRY_MAX + 2):
        # 每次尝试独立模型 span；退出 span 后再执行重试事件与退避等待
        _retry_pending: tuple | None = None
        _stream_call = bool(state.stream and state.chat_fn is None)
        with otel_tracing.model_call_span(
                model=state.model,
                provider=str(state.data.get("provider") or ""),
                protocol=state.protocol,
                stream=_stream_call,
                round_no=round_no,
                attempt=attempt,
                messages=state.messages,
                tools=state.schemas,
                temperature=state.temperature,
                max_tokens=state.max_tokens) as mspan:
            try:
                with otel_tracing.suppress_llm_model_span():
                    if _stream_call:
                        response = llm_service.chat_completion_stream(
                            state.messages,
                            model=state.model,
                            base_url=state.base_url,
                            api_key=state.api_key,
                            temperature=state.temperature,
                            max_tokens=state.max_tokens,
                            max_input_tokens=state.max_input_tokens,
                            reasoning_effort=state.reasoning_effort,
                            protocol=state.protocol,
                            timeout=step_timeout,
                            tools=state.schemas,
                            tool_choice="auto",
                            cancel_event=state.cancel_event,
                            on_delta=_on_delta_stream,
                            on_reasoning=lambda text: state.emit(
                                "reasoning_delta", round=round_no, text=text),
                        )
                    else:
                        response = state.call_chat(
                            state.messages,
                            model=state.model,
                            base_url=state.base_url,
                            api_key=state.api_key,
                            temperature=state.temperature,
                            max_tokens=state.max_tokens,
                            max_input_tokens=state.max_input_tokens,
                            reasoning_effort=state.reasoning_effort,
                            protocol=state.protocol,
                            timeout=step_timeout,
                            tools=state.schemas,
                            tool_choice="auto",
                        )
            except llm_service.LLMError as e:
                if e.code == "LLM_CANCELLED":
                    mspan.set_attr("daybreak.llm.error_code", e.code)
                    mspan.mark_error(e.code, e.message or str(e), exc=e,
                                     exception_type=type(e).__name__)
                    state.emit("cancelled", round=round_no, reason="cancel_event")
                    raise AgentError("NODE_CANCELLED",
                                     "Agent node has been cancelled") from None
                # 可重试：瞬态错 + 本轮未流出正文增量 + 还有重试次数
                can_retry = (_is_transient_llm_error(e)
                             and not round_emitted["v"]
                             and attempt <= _LLM_RETRY_MAX)
                if can_retry:
                    wait_s = _LLM_RETRY_WAITS[attempt - 1]
                    # 先标记模型 span 错误（后续 remaining 可能抛 NODE_TIMEOUT）
                    mspan.set_attr("daybreak.llm.error_code", str(e.code or ""))
                    mspan.mark_error(e.code or "NODE_AGENT_FAILED",
                                     e.message or str(e), exc=e,
                                     exception_type=type(e).__name__)
                    if state.remaining() > wait_s:
                        mspan.set_attr("daybreak.llm.retryable", True)
                        _retry_pending = (attempt, wait_s, e)
                    else:
                        mspan.set_attr("daybreak.llm.retryable", False)
                        state.emit("model_error", round=round_no,
                                   code=e.code or "NODE_AGENT_FAILED",
                                   message=e.message or str(e))
                        raise AgentError(e.code or "NODE_AGENT_FAILED",
                                         e.message or str(e)) from None
                else:
                    mspan.set_attrs({
                        "daybreak.llm.error_code": str(e.code or ""),
                        "daybreak.llm.retryable": False,
                    })
                    mspan.mark_error(e.code or "NODE_AGENT_FAILED",
                                     e.message or str(e), exc=e,
                                     exception_type=type(e).__name__)
                    state.emit("model_error", round=round_no,
                               code=e.code or "NODE_AGENT_FAILED",
                               message=e.message or str(e))
                    raise AgentError(e.code or "NODE_AGENT_FAILED",
                                     e.message or str(e)) from None
            except AgentError:
                # 上下文管理器按 e.code 自动标记模型 span 错误
                raise
            except Exception as e:  # noqa: BLE001 —— 模型调用异常统一收敛
                mspan.mark_error("NODE_AGENT_FAILED", str(e), exc=e,
                                 exception_type=type(e).__name__)
                state.emit("model_error", round=round_no,
                           code="NODE_AGENT_FAILED", message=str(e))
                raise AgentError("NODE_AGENT_FAILED",
                                 f"模型调用失败：{e}") from None
            else:
                if isinstance(response, dict):
                    try:
                        otel_tracing._apply_llm_response(
                            mspan, response, requested_model=state.model)
                    except Exception:  # noqa: BLE001 —— 埋点异常不影响业务
                        pass
                    state.otel_model_context = mspan.context
                    mspan.mark_ok()
                    break
                # 非 dict 响应：模型 span 标记错误，退出后按既有逻辑抛错
                mspan.mark_error("NODE_AGENT_FAILED", "模型返回格式异常",
                                 exception_type="NODE_AGENT_FAILED")
                break
        if _retry_pending is not None:
            retry_attempt, wait_s, _retry_err = _retry_pending
            state.emit("model_retry", round=round_no, attempt=retry_attempt,
                       wait_s=wait_s,
                       reason=_retry_err.message or _retry_err.code or "LLM_ERROR")
            # 退避等待期间看护 cancel_event：用户点停止则立即中止，不空等
            backoff_deadline = time.monotonic() + wait_s
            while time.monotonic() < backoff_deadline:
                if state.cancel_event is not None and state.cancel_event.is_set():
                    state.emit("cancelled", round=round_no, reason="cancel_event")
                    raise AgentError("NODE_CANCELLED",
                                     "Agent 节点已取消") from None
                time.sleep(min(0.1,
                               max(0.0, backoff_deadline - time.monotonic())))
            retry_count += 1
            continue
    duration_ms = int((time.monotonic() - started) * 1000)
    if not isinstance(response, dict):
        raise AgentError("NODE_AGENT_FAILED", "模型返回格式异常")

    content = str(response.get("content") or "")
    tool_calls = response.get("tool_calls")
    if not isinstance(tool_calls, list):
        tool_calls = []
    raw_message = response.get("message")
    message = dict(raw_message) if isinstance(raw_message, dict) else {}
    message["role"] = "assistant"
    if "content" not in message:
        message["content"] = content
    if tool_calls:
        message["tool_calls"] = tool_calls
    final_model = str(response.get("model") or state.model)
    _merge_usage(state.usage, response.get("usage"))
    state.emit("model_end", round=round_no, model=final_model,
               duration_ms=duration_ms, content_chars=len(content),
               tool_calls=len(tool_calls), usage=response.get("usage"))

    step_model = {"type": "model", "content": content, "duration_ms": duration_ms}
    if final_model:
        step_model["name"] = final_model
    state.steps.append(step_model)
    # 追加 assistant 消息必须走 _NotifyingList.append 触发 message_hook
    state.messages.append(message)

    state.content = content
    state.tool_calls = tool_calls
    state.assistant_message = message
    state.response = response
    state.final_model = final_model
    state.round_emitted = bool(round_emitted["v"])
    state.retries = retry_count
    state.thinking_duration_ms = duration_ms

    if not tool_calls:
        state.termination = {"reason": "no_tool_calls", "truncated": False}
        reason = "no_tool_calls"
    elif not state.entries:
        # 未配置工具时只允许一轮模型调用
        state.termination = {"reason": "no_tools", "truncated": False}
        reason = "no_tools"
    else:
        state.termination = None
        reason = "tool_calls"

    return {
        "phase": AgentPhase.THINKING,
        "content": content,
        "tool_calls": tool_calls,
        "assistant_message": message,
        "response": response,
        "final_model": final_model,
        "usage": state.usage,
        "termination": state.termination,
        "__reason__": reason,
    }


def _route_after_thinking(state: AgentRunState) -> str:
    """thinking 条件路由：无 tool_calls 或未配置工具 → terminated，否则 tool。"""
    if not state.tool_calls or not state.entries:
        return AgentPhase.TERMINATED.value
    return AgentPhase.TOOL.value


def _tool_span_kind(entry: Any) -> str:
    """工具族归类（用于工具 span 的 daybreak.tool.kind 属性）。"""
    if not isinstance(entry, dict):
        return "unknown"
    kind = str(entry.get("kind") or "").strip()
    if kind == "knowledge_write":
        return "knowledge"
    return kind or "unknown"


def _node_tool(state: AgentRunState) -> dict:
    """tool 阶段：子 Agent fan-out 预计算 + 顺序工具执行与 observation 回填。"""
    state.phase = AgentPhase.TOOL
    round_no = state.round_no
    tool_calls = state.tool_calls
    registry = state.registry
    steps = state.steps
    messages = state.messages
    outcomes: list[dict] = []
    fanout_stats = {"triggered": 0, "concurrency": 0, "duration_ms": 0}
    # 本次运行模型请求的工具调用总数（与模型响应 tool_calls.count 对齐）
    state.otel_tool_calls_count += len(tool_calls)

    # ---- 运行时 fan-out：同一轮 ≥2 个子 Agent 调用并发执行 ----
    # 子 Agent 之间无共享状态，可安全并发；结果按 call 顺序回填，
    # 主循环遇到已并发执行的 call 直接消费预计算结果（不再重复执行）。
    fanout_obs: dict[str, tuple] = {}
    subagent_calls: list = []
    for _ci, _c in enumerate(tool_calls):
        if not isinstance(_c, dict):
            continue
        _fn = _c.get("function") if isinstance(_c.get("function"), dict) else {}
        _nm = str(_fn.get("name") or "").strip()
        _ent = registry.get(_nm)
        if _ent is not None and _ent.get("kind") == "subagent":
            subagent_calls.append((_ci, _c, _ent, _nm))
    if len(subagent_calls) >= 2:
        from concurrent.futures import ThreadPoolExecutor
        _remaining_now = state.remaining()
        fanout_started = time.monotonic()
        # 本轮模型 span 的 Context（不可变，显式跨线程传给 worker）
        model_ctx = state.otel_model_context
        # worker 线程内工具 span 被标记错误的次数（线程安全汇总回主线程）
        _fanout_trace_errors: list[int] = []
        _fanout_trace_errors_lock = threading.Lock()

        def _count_fanout_trace_error() -> None:
            with _fanout_trace_errors_lock:
                _fanout_trace_errors.append(1)

        def _fan_worker(pair):
            _ci, _c, _ent, _nm = pair
            _fn = _c.get("function") or {}
            _cid = str(_c.get("id") or f"call_{round_no}_{_ci + 1}")
            _raw_args = _fn.get("arguments")
            with otel_tracing.tool_call_span(
                    tool_name=_nm, tool_call_id=_cid, tool_kind="subagent",
                    raw_args=_raw_args, round_no=round_no,
                    parent_context=model_ctx) as tspan:
                _args, _err = _parse_arguments(_raw_args)
                if _err:
                    tspan.mark_error("TOOL_ARGUMENT_INVALID", _err,
                                     exception_type="TOOL_ARGUMENT_INVALID")
                    _count_fanout_trace_error()
                    _obs_err = _serialize({"error": _err})
                    tspan.set_attrs({
                        "daybreak.output.chars": len(_obs_err),
                        "daybreak.output.summary": otel_tracing.summarize_output(
                            _err, limit=256),
                    })
                    return _cid, _obs_err, {
                        "type": "tool", "name": _nm, "arguments": _args,
                        "error": _err, "duration_ms": 0}
                state.emit("tool_start", round=round_no, name=_nm, kind="subagent",
                           tool_call_id=_cid,
                           args=workflow_service._mask_secrets(_args))
                if state.before_tool is not None:
                    try:
                        _dec = state.before_tool(_ent, _nm, _args)
                    except BaseException as _exc:  # noqa: BLE001
                        tspan.mark_error("TOOL_APPROVAL_HOOK_ERROR", str(_exc),
                                         exc=_exc,
                                         exception_type=type(_exc).__name__)
                        _count_fanout_trace_error()
                        raise
                    if isinstance(_dec, dict) and "tool_result" in _dec:
                        _obs = _serialize(_dec["tool_result"])
                        tspan.set_attrs({
                            "daybreak.tool.approval": "short_circuited",
                            "daybreak.tool.short_circuited": True,
                            "daybreak.output.chars": len(_obs),
                            "daybreak.output.summary": otel_tracing.summarize_output(
                                _dec.get("tool_result"), limit=256),
                        })
                        tspan.mark_ok()
                        state.emit("tool_end", round=round_no, name=_nm,
                                   tool_call_id=_cid, duration_ms=0,
                                   result_chars=len(_obs), result_preview=_obs[:2000])
                        return _cid, _obs, {"type": "tool", "name": _nm,
                                            "arguments": _args, "result": _obs,
                                            "duration_ms": 0}
                    if isinstance(_dec, dict) and _dec.get("approved") is False:
                        _reason = str(_dec.get("reason") or "用户拒绝执行该操作")
                        _obs = _serialize({"error": "TOOL_APPROVAL_DENIED",
                                           "message": _reason})
                        tspan.set_attrs({
                            "daybreak.tool.denied": True,
                            "daybreak.tool.approval": "denied",
                            "daybreak.output.chars": len(_obs),
                            "daybreak.output.summary": otel_tracing.summarize_output(
                                _reason, limit=256),
                        })
                        tspan.mark_error("TOOL_APPROVAL_DENIED", _reason,
                                         exception_type="TOOL_APPROVAL_DENIED")
                        _count_fanout_trace_error()
                        state.emit("tool_end", round=round_no, name=_nm,
                                   tool_call_id=_cid, duration_ms=0, denied=True)
                        return _cid, _obs, {"type": "tool", "name": _nm,
                                            "arguments": _args, "error": _reason,
                                            "denied": True, "duration_ms": 0}
                    if isinstance(_dec, dict):
                        tspan.set_attr("daybreak.tool.approval", "approved")
                _t0 = time.monotonic()
                try:
                    _res = state.run_subagent(_ent, _args, _remaining_now)
                except AgentError as _ae:
                    tspan.mark_error(_ae.code or "TOOL_EXECUTION_FAILED",
                                     _ae.message or str(_ae), exc=_ae,
                                     exception_type=type(_ae).__name__)
                    _count_fanout_trace_error()
                    state.emit("tool_end", round=round_no, name=_nm,
                               tool_call_id=_cid,
                               duration_ms=int((time.monotonic() - _t0) * 1000),
                               error=_ae.message or _ae.code)
                    raise
                except Exception as _we:  # noqa: BLE001
                    _txt = str(getattr(_we, "message", "") or _we) or "工具执行失败"
                    _obs_we = _serialize({"error": _txt})
                    tspan.set_attrs({
                        "daybreak.output.chars": len(_obs_we),
                        "daybreak.output.summary": otel_tracing.summarize_output(
                            _txt, limit=256),
                    })
                    tspan.mark_error("TOOL_EXECUTION_FAILED", _txt, exc=_we,
                                     exception_type=type(_we).__name__)
                    _count_fanout_trace_error()
                    state.emit("tool_end", round=round_no, name=_nm,
                               tool_call_id=_cid,
                               duration_ms=int((time.monotonic() - _t0) * 1000),
                               error=_txt)
                    return _cid, _serialize({"error": _txt}), {
                        "type": "tool", "name": _nm, "arguments": _args,
                        "error": _txt,
                        "duration_ms": int((time.monotonic() - _t0) * 1000)}
                _dur = int((time.monotonic() - _t0) * 1000)
                _obs = (_serialize(_res) if isinstance(_res, dict)
                        else _serialize({"result": _res}))
                state.emit("tool_end", round=round_no, name=_nm, tool_call_id=_cid,
                           duration_ms=_dur, result_chars=len(_obs),
                           result_preview=_obs[:2000])
                _res_err: tuple[str, str] | None = None
                if isinstance(_res, dict) and (
                        _res.get("ok") is False or _res.get("error")):
                    _code_raw = _res.get("code")
                    _rcode = (str(_code_raw)
                              if isinstance(_code_raw, str) and _code_raw.strip()
                              else "TOOL_RETURNED_ERROR")
                    _rmsg = str(_res.get("error") or _res.get("message")
                                or "工具执行失败")
                    _res_err = (_rcode, _rmsg)
                if _res_err is not None:
                    tspan.set_attrs({
                        "daybreak.output.chars": len(_obs),
                        "daybreak.output.summary": otel_tracing.summarize_output(
                            _res_err[1], limit=256),
                    })
                    tspan.mark_error(_res_err[0], _res_err[1],
                                     exception_type=_res_err[0])
                    _count_fanout_trace_error()
                else:
                    tspan.set_attrs({
                        "daybreak.output.chars": len(_obs),
                        "daybreak.output.summary": otel_tracing.summarize_output(
                            _res if isinstance(_res, dict) else _obs, limit=256),
                        "daybreak.tool.short_circuited": False,
                    })
                    tspan.mark_ok()
                return _cid, _obs, {"type": "tool", "name": _nm,
                                    "arguments": _args, "result": _obs,
                                    "duration_ms": _dur}

        with ThreadPoolExecutor(max_workers=min(len(subagent_calls), 8)) as _pool:
            for _cid, _obs, _step in _pool.map(_fan_worker, subagent_calls):
                fanout_obs[_cid] = (_obs, _step)
        state.otel_tool_errors_count += len(_fanout_trace_errors)
        fanout_stats = {
            "triggered": len(subagent_calls),
            "concurrency": min(len(subagent_calls), 8),
            "duration_ms": int((time.monotonic() - fanout_started) * 1000),
        }

    # ---- 顺序处理全部 tool_calls（fan-out 结果按 call 顺序消费） ----
    for index, call in enumerate(tool_calls):
        state.check_cancel()
        call = call if isinstance(call, dict) else {}
        function = call.get("function") if isinstance(call.get("function"), dict) else {}
        name = str(function.get("name") or "").strip()
        call_id = str(call.get("id") or f"call_{round_no}_{index + 1}")
        # 已并发执行完的子 Agent 调用：直接消费预计算结果，保持 call 顺序
        if call_id in fanout_obs:
            _obs, _step = fanout_obs.pop(call_id)
            steps.append(_step)
            messages.append({"role": "tool", "tool_call_id": call_id,
                             "content": _obs})
            outcomes.append({
                "call_id": call_id, "name": name,
                "status": ("denied" if _step.get("denied")
                           else ("error" if "error" in _step else "ok")),
                "observation": _obs, "step": _step,
                "duration_ms": _step.get("duration_ms", 0),
                "denied": bool(_step.get("denied")),
            })
            continue
        # 每次工具调用一个独立工具 span，父上下文固定为本轮成功模型 span
        raw_args = function.get("arguments")
        entry = registry.get(name)
        with otel_tracing.tool_call_span(
                tool_name=name, tool_call_id=call_id,
                tool_kind=_tool_span_kind(entry), raw_args=raw_args,
                round_no=round_no,
                parent_context=state.otel_model_context) as tspan:
            args, arg_error = _parse_arguments(raw_args)
            if arg_error:
                tspan.mark_error("TOOL_ARGUMENT_INVALID", arg_error,
                                 exception_type="TOOL_ARGUMENT_INVALID")
                state.otel_tool_errors_count += 1
                state.emit("tool_end", round=round_no, name=name,
                           duration_ms=0, error=arg_error)
                observation = _serialize({"error": arg_error})
                tspan.set_attrs({
                    "daybreak.output.chars": len(observation),
                    "daybreak.output.summary": otel_tracing.summarize_output(
                        arg_error, limit=256),
                })
                step = {
                    "type": "tool", "name": name, "arguments": args,
                    "error": arg_error, "duration_ms": 0,
                }
                steps.append(step)
                messages.append({"role": "tool", "tool_call_id": call_id,
                                 "content": observation})
                outcomes.append({
                    "call_id": call_id, "name": name, "status": "error",
                    "observation": observation, "step": step,
                    "duration_ms": 0, "denied": False,
                })
                continue
            if entry is None:
                error_text = f"未知工具：{name or '(空)'}"
                tspan.mark_error("TOOL_NOT_FOUND", error_text,
                                 exception_type="TOOL_NOT_FOUND")
                state.otel_tool_errors_count += 1
                state.emit("tool_end", round=round_no, name=name,
                           duration_ms=0, error=error_text)
                observation = _serialize({"error": error_text})
                tspan.set_attrs({
                    "daybreak.output.chars": len(observation),
                    "daybreak.output.summary": otel_tracing.summarize_output(
                        error_text, limit=256),
                })
                step = {
                    "type": "tool", "name": name, "arguments": args,
                    "error": error_text, "duration_ms": 0,
                }
                steps.append(step)
                messages.append({"role": "tool", "tool_call_id": call_id,
                                 "content": observation})
                outcomes.append({
                    "call_id": call_id, "name": name, "status": "error",
                    "observation": observation, "step": step,
                    "duration_ms": 0, "denied": False,
                })
                continue

            tool_timeout = state.remaining()
            tool_started = time.monotonic()
            state.emit("tool_start", round=round_no, name=name,
                       kind=entry.get("kind", ""),
                       tool_call_id=call_id,
                       args=workflow_service._mask_secrets(args))
            # 执行前审批钩子：返回 {"approved": False, "reason": ...} 时不执行，
            # 将拒绝原因作为 tool observation 回传给模型继续处理。
            # 若钩子返回 dict 含 "tool_result" 键，则直接以该值为 tool observation
            # （跳过正常执行），用于反问（ask_user）等需回填自定义结果的场景。
            if state.before_tool is not None:
                try:
                    decision = state.before_tool(entry, name, args)
                except BaseException as exc:  # noqa: BLE001 —— 钩子异常外溢保持原样
                    tspan.mark_error("TOOL_APPROVAL_HOOK_ERROR", str(exc),
                                     exc=exc, exception_type=type(exc).__name__)
                    state.otel_tool_errors_count += 1
                    raise
                if isinstance(decision, dict) and "tool_result" in decision:
                    # 自定义 observation：跳过执行，直接回填结果
                    duration_ms = int((time.monotonic() - tool_started) * 1000)
                    observation = _serialize(decision["tool_result"])
                    tspan.set_attrs({
                        "daybreak.tool.approval": "short_circuited",
                        "daybreak.tool.short_circuited": True,
                        "daybreak.output.chars": len(observation),
                        "daybreak.output.summary": otel_tracing.summarize_output(
                            decision.get("tool_result"), limit=256),
                    })
                    tspan.mark_ok()
                    state.emit("tool_end", round=round_no, name=name,
                               tool_call_id=call_id,
                               duration_ms=duration_ms,
                               result_chars=len(observation),
                               result_preview=observation[:2000])
                    step = {
                        "type": "tool", "name": name, "arguments": args,
                        "result": observation,
                        "duration_ms": duration_ms,
                    }
                    steps.append(step)
                    messages.append({"role": "tool", "tool_call_id": call_id,
                                     "content": observation})
                    outcomes.append({
                        "call_id": call_id, "name": name, "status": "ok",
                        "observation": observation, "step": step,
                        "duration_ms": duration_ms, "denied": False,
                    })
                    continue
                if not isinstance(decision, dict) or decision.get("approved") is False:
                    reason = str((decision or {}).get("reason")
                                 or "用户拒绝执行该操作") if isinstance(decision, dict) \
                        else "工具审批未通过"
                    duration_ms = int((time.monotonic() - tool_started) * 1000)
                    observation = _serialize({
                        "error": "TOOL_APPROVAL_DENIED", "message": reason,
                    })
                    tspan.set_attrs({
                        "daybreak.tool.denied": True,
                        "daybreak.tool.approval": "denied",
                        "daybreak.output.chars": len(observation),
                        "daybreak.output.summary": otel_tracing.summarize_output(
                            reason, limit=256),
                    })
                    tspan.mark_error("TOOL_APPROVAL_DENIED", reason,
                                     exception_type="TOOL_APPROVAL_DENIED")
                    state.otel_tool_errors_count += 1
                    state.emit("tool_end", round=round_no, name=name,
                               tool_call_id=call_id,
                               duration_ms=duration_ms, denied=True)
                    step = {
                        "type": "tool", "name": name, "arguments": args,
                        "error": reason, "denied": True,
                        "duration_ms": duration_ms,
                    }
                    steps.append(step)
                    messages.append({"role": "tool", "tool_call_id": call_id,
                                     "content": observation})
                    outcomes.append({
                        "call_id": call_id, "name": name, "status": "denied",
                        "observation": observation, "step": step,
                        "duration_ms": duration_ms, "denied": True,
                    })
                    continue
                tspan.set_attr("daybreak.tool.approval", "approved")
            try:
                if state.tool_runner is not None:
                    result = state.tool_runner(name, args, tool_timeout)
                elif entry["kind"] == "builtin":
                    result = _run_builtin_tool(entry, args, tool_timeout,
                                               state.cancel_event, state.workspace,
                                               state.data, state.skill_roots)
                elif entry["kind"] == "plugin":
                    result = _run_plugin_tool(entry, args, tool_timeout,
                                              state.cancel_event)
                elif entry["kind"] == "mcp":
                    result = _run_mcp_tool(entry, args, tool_timeout, state.clients)
                elif entry["kind"] == "subagent":
                    result = state.run_subagent(entry, args, tool_timeout)
                elif entry["kind"] == "knowledge":
                    result = _run_knowledge_tool(entry, args)
                elif entry["kind"] == "knowledge_write":
                    result = _run_knowledge_write_tool(entry, args)
                elif entry["kind"] == "skill":
                    result = _run_skill_tool(entry, args)
                elif entry["kind"] == "computer":
                    result = _run_computer_tool(entry, args, state.cancel_event)
                elif entry["kind"] == "canvas":
                    # 画布工具族：经画布 Agent 服务的草稿工具表执行（定义与
                    # 执行器在 workflow_agent_service，惰性导入避免循环依赖）
                    from . import workflow_agent_service
                    canvas_session = state.data.get("canvas_session") or {}
                    if not str(canvas_session.get("workflow_id") or "").strip() \
                            or not str(canvas_session.get("session_id") or "").strip():
                        # 会话上下文缺失时不抛异常，作为 observation 回给模型
                        result = {"ok": False, "error": "画布会话未初始化"}
                    else:
                        result = workflow_agent_service.execute_canvas_tool(
                            entry.get("canvas"), canvas_session, args)
                else:
                    result = _run_browser_tool(
                        entry["browser"], args, tool_timeout, state.cancel_event,
                        state.tab_id, {**state.ctx, "step_no": round_no})
            except AgentError as e:
                tspan.mark_error(e.code or "TOOL_EXECUTION_FAILED",
                                 e.message or str(e), exc=e,
                                 exception_type=type(e).__name__)
                state.otel_tool_errors_count += 1
                state.emit("tool_end", round=round_no, name=name,
                           tool_call_id=call_id,
                           duration_ms=int((time.monotonic() - tool_started) * 1000),
                           error=e.message or e.code)
                raise
            except Exception as e:  # noqa: BLE001 —— 工具错误转 observation
                code = getattr(e, "code", "")
                if code == "NODE_CANCELLED":
                    _cancel_msg = getattr(e, "message", "") or "Agent 节点已取消"
                    tspan.mark_error("NODE_CANCELLED", _cancel_msg, exc=e,
                                     exception_type=type(e).__name__)
                    state.otel_tool_errors_count += 1
                    state.emit("tool_end", round=round_no, name=name,
                               tool_call_id=call_id,
                               duration_ms=int((time.monotonic() - tool_started) * 1000),
                               error=getattr(e, "message", "") or "Agent 节点已取消")
                    raise AgentError("NODE_CANCELLED",
                                     getattr(e, "message", "") or "Agent 节点已取消") from None
                error_text = str(getattr(e, "message", "") or e) or "工具执行失败"
                tspan.mark_error("TOOL_EXECUTION_FAILED", error_text, exc=e,
                                 exception_type=type(e).__name__)
                state.otel_tool_errors_count += 1
                state.emit("tool_end", round=round_no, name=name,
                           tool_call_id=call_id,
                           duration_ms=int((time.monotonic() - tool_started) * 1000),
                           error=error_text)
                step = {
                    "type": "tool", "name": name, "arguments": args,
                    "error": error_text,
                    "duration_ms": int((time.monotonic() - tool_started) * 1000),
                }
                steps.append(step)
                observation = _serialize({"error": error_text})
                tspan.set_attrs({
                    "daybreak.output.chars": len(observation),
                    "daybreak.output.summary": otel_tracing.summarize_output(
                        error_text, limit=256),
                })
                messages.append({"role": "tool", "tool_call_id": call_id,
                                 "content": observation})
                outcomes.append({
                    "call_id": call_id, "name": name, "status": "error",
                    "observation": observation, "step": step,
                    "duration_ms": step["duration_ms"], "denied": False,
                })
                continue
            try:
                state.check_cancel()
            except BaseException as exc:  # noqa: BLE001 —— 取消落在当前工具 span 上
                tspan.mark_error(getattr(exc, "code", None) or "NODE_CANCELLED",
                                 getattr(exc, "message", "") or str(exc),
                                 exc=exc, exception_type=type(exc).__name__)
                state.otel_tool_errors_count += 1
                raise
            if entry["kind"] == "subagent" and isinstance(result, dict):
                _merge_usage(state.usage, result.pop("usage", None))
            observation = _serialize(result)
            tool_duration = int((time.monotonic() - tool_started) * 1000)
            state.emit("tool_end", round=round_no, name=name,
                       tool_call_id=call_id,
                       duration_ms=tool_duration, result_chars=len(observation),
                       result_preview=observation[:2000])
            # 工具正常返回但为错误 dict（ok is False 或非空 error）时标记 ERROR
            _result_err: tuple[str, str] | None = None
            if isinstance(result, dict) and (
                    result.get("ok") is False or result.get("error")):
                _code_raw = result.get("code")
                _err_code = (str(_code_raw)
                             if isinstance(_code_raw, str) and _code_raw.strip()
                             else "TOOL_RETURNED_ERROR")
                _err_msg = str(result.get("error") or result.get("message")
                               or "工具执行失败")
                _result_err = (_err_code, _err_msg)
            if _result_err is not None:
                tspan.set_attrs({
                    "daybreak.output.chars": len(observation),
                    "daybreak.output.summary": otel_tracing.summarize_output(
                        _result_err[1], limit=256),
                })
                tspan.mark_error(_result_err[0], _result_err[1],
                                 exception_type=_result_err[0])
                state.otel_tool_errors_count += 1
            else:
                tspan.set_attrs({
                    "daybreak.output.chars": len(observation),
                    "daybreak.output.summary": otel_tracing.summarize_output(
                        result, limit=256),
                    "daybreak.tool.short_circuited": False,
                })
                tspan.mark_ok()
            step = {
                "type": "tool", "name": name, "arguments": args,
                "result": observation,
                "duration_ms": tool_duration,
            }
            steps.append(step)
            messages.append({"role": "tool", "tool_call_id": call_id,
                             "content": _tool_observation_content(
                                 entry, result, observation, state.vision_feedback)})
            outcomes.append({
                "call_id": call_id, "name": name, "status": "ok",
                "observation": observation, "step": step,
                "duration_ms": tool_duration, "denied": False,
            })

    state.tool_outcomes = outcomes
    state.fanout_stats = fanout_stats
    state.phase = AgentPhase.OBSERVE
    return {
        "phase": AgentPhase.OBSERVE,
        "tool_outcomes": outcomes,
        "fanout_stats": fanout_stats,
        "usage": state.usage,
    }


def _node_observe(state: AgentRunState) -> dict:
    """observe 阶段：取消/超时检查、max_steps 截断判定与轮次推进。"""
    state.phase = AgentPhase.OBSERVE
    state.check_cancel()
    if state.round_no < state.max_steps:
        # 等价于现有下一轮开头的 _remaining() 检查时机
        state.remaining()
        state.round_no += 1
        state.termination = None
        return {
            "phase": AgentPhase.OBSERVE,
            "round_no": state.round_no,
            "termination": None,
            "__reason__": "next_round",
        }
    # 到达 max_steps 仍有工具调用请求：标记截断（等价原 for-else）
    state.truncated = True
    state.termination = {"reason": "max_steps", "truncated": True}
    return {
        "phase": AgentPhase.OBSERVE,
        "round_no": state.round_no,
        "truncated": True,
        "termination": state.termination,
        "__reason__": "max_steps",
    }


def _route_after_observe(state: AgentRunState) -> str:
    """observe 条件路由：达到 max_steps → terminated，否则回到 thinking。"""
    if state.termination and state.termination.get("reason") == "max_steps":
        return AgentPhase.TERMINATED.value
    return AgentPhase.THINKING.value


def _node_terminated(state: AgentRunState) -> dict:
    """terminated 阶段：发送 agent_end 终态事件，收尾返回现有结果结构。"""
    state.phase = AgentPhase.TERMINATED
    state.emit("agent_end", duration_ms=int((time.monotonic() - state.started_total) * 1000),
               steps=len(state.steps), usage=state.usage,
               truncated=state.truncated, model=state.final_model,
               warnings=len(state.warnings))
    return {"phase": AgentPhase.TERMINATED}


# 按 max_steps 缓存已编译状态机图（只读可并发共享）
_AGENT_GRAPH_CACHE: dict[int, CompiledGraph] = {}
_AGENT_GRAPH_LOCK = threading.Lock()


def _build_agent_graph(max_steps: int = _MAX_STEPS_DEFAULT) -> CompiledGraph:
    """构建固定拓扑：thinking(条件) → tool → observe(条件) → terminated → END。"""
    key = int(max_steps)
    cached = _AGENT_GRAPH_CACHE.get(key)
    if cached is not None:
        return cached
    graph = StateGraph()
    graph.add_node(AgentPhase.THINKING.value, _node_thinking)
    graph.add_node(AgentPhase.TOOL.value, _node_tool)
    graph.add_node(AgentPhase.OBSERVE.value, _node_observe)
    graph.add_node(AgentPhase.TERMINATED.value, _node_terminated)
    graph.add_conditional_edges(
        AgentPhase.THINKING.value,
        _route_after_thinking,
        mapping={
            "tool": AgentPhase.TOOL.value,
            "terminated": AgentPhase.TERMINATED.value,
        },
    )
    graph.add_edge(AgentPhase.TOOL.value, AgentPhase.OBSERVE.value)
    graph.add_conditional_edges(
        AgentPhase.OBSERVE.value,
        _route_after_observe,
        mapping={
            "thinking": AgentPhase.THINKING.value,
            "terminated": AgentPhase.TERMINATED.value,
        },
    )
    graph.add_edge(AgentPhase.TERMINATED.value, END)
    graph.set_entry_point(AgentPhase.THINKING.value)
    compiled = graph.compile(max_transitions=max(key * 3 + 4, 16))
    with _AGENT_GRAPH_LOCK:
        _AGENT_GRAPH_CACHE[key] = compiled
    return compiled


def run_agent(data, *, timeout: float = _DEFAULT_TOTAL_TIMEOUT,
              cancel_event=None, tab_id: str = "", workflow_id: str = "",
              run_id: str = "", node_id: str = "", agent_id: str = "",
              request_id: str = "", chat_fn=None, tool_runner=None,
              mcp_factory=None, depth: int = 0, stack: tuple = (),
              subagent_runner=None, log_path=None, event_fn=None,
              logger=None, history=None, return_messages: bool = False,
              attachments=None, stream: bool = False, before_tool=None,
              agent_chat_sink=None, resume_messages=None, message_hook=None,
              state_observer=None, include_trace: bool = False) -> dict:
    """执行一次 Agent 节点：多轮模型调用 + 工具调用，返回节点输出。

    history：上一轮对话的 [{role: user|assistant, content: str}]，插在系统提示词
    与本次用户消息之间；attachments 为当前轮附件（[{name,type,value}]）；
    return_messages=True 时输出里附带完整 messages，供多轮会话服务持久化。
    resume_messages：断点续跑——跳过 history + prompt 用户消息，直接以该消息列表
    （含本轮 user 与已完成的 assistant/tool）接上系统提示词继续执行；message_hook
    在每条消息追加后回调，供上层增量落盘检查点。
    state_observer：可选状态转换观测回调（轻量 trace 记录，异常吞掉）；
    include_trace=True 时返回结果追加 "trace"（默认不影响结果键集合）。
    """
    if not isinstance(data, dict):
        raise AgentError("NODE_AGENT_INVALID", "Agent 节点数据必须是对象")

    target = str(agent_id or "").strip()
    if not target:
        target = (f"workflow:{workflow_id}/node:{node_id}"
                  if (workflow_id or node_id) else "agent")
    # 根 span 覆盖准备与状态机执行；不传 parent_context，自动继承当前 Context
    # （顶层成为新 trace 根；嵌套子 Agent 在工具 span 上下文内调用时成为其子节点）
    with otel_tracing.agent_run_span(
            data=data, target=target, run_key="", request_id=request_id,
            workflow_id=workflow_id, node_id=node_id, agent_id=agent_id,
            depth=depth) as root_scope:
        state = _prepare_agent_run(
            data,
            timeout=timeout,
            cancel_event=cancel_event,
            tab_id=tab_id,
            workflow_id=workflow_id,
            run_id=run_id,
            node_id=node_id,
            agent_id=agent_id,
            request_id=request_id,
            chat_fn=chat_fn,
            tool_runner=tool_runner,
            mcp_factory=mcp_factory,
            depth=depth,
            stack=stack,
            subagent_runner=subagent_runner,
            log_path=log_path,
            event_fn=event_fn,
            logger=logger,
            history=history,
            attachments=attachments,
            stream=stream,
            before_tool=before_tool,
            agent_chat_sink=agent_chat_sink,
            resume_messages=resume_messages,
            message_hook=message_hook,
        )
        # 根 span 创建早于 state 准备：回填真实运行参数（埋点异常不影响业务）
        try:
            _root_run_attrs: dict[str, Any] = {
                "daybreak.agent.max_steps": int(state.max_steps),
                "daybreak.agent.tools.count": len(state.entries),
            }
            if state.run_key:
                _root_run_attrs["daybreak.agent.run_key"] = str(state.run_key)[:128]
            root_scope.set_attrs(_root_run_attrs)
        except Exception:  # noqa: BLE001 —— 埋点异常不影响业务
            pass
        graph = _build_agent_graph(state.max_steps)
        try:
            _final_state, trace = graph.invoke(
                state, state_observer=state_observer, collect_trace=include_trace)
            result = {
                "content": state.content,
                "steps": state.steps,
                "usage": state.usage,
                "truncated": state.truncated,
                "model": state.final_model,
                "warnings": state.warnings,
            }
            if return_messages:
                result["messages"] = state.messages
            if state.owns_logger and state.logger is not None:
                result["log_path"] = display_log_path(state.logger.path)
            if include_trace:
                state.trace = trace
                result["trace"] = trace
            # 根 span 统计与 usage 聚合（成功路径）
            try:
                usage = state.usage if isinstance(state.usage, dict) else {}
                _root_attrs: dict[str, Any] = {
                    "daybreak.agent.rounds": int(state.round_no),
                    "daybreak.agent.steps.count": len(state.steps),
                    "daybreak.agent.tool_calls.count": int(state.otel_tool_calls_count),
                    "daybreak.agent.tool_errors.count": int(state.otel_tool_errors_count),
                    "daybreak.agent.truncated": bool(state.truncated),
                }
                _inp = usage.get("prompt_tokens")
                if _inp is None:
                    _inp = usage.get("input_tokens")
                _out = usage.get("completion_tokens")
                if _out is None:
                    _out = usage.get("output_tokens")
                if isinstance(_inp, int) and not isinstance(_inp, bool):
                    _root_attrs["gen_ai.usage.input_tokens"] = int(_inp)
                if isinstance(_out, int) and not isinstance(_out, bool):
                    _root_attrs["gen_ai.usage.output_tokens"] = int(_out)
                root_scope.set_attrs(_root_attrs)
            except Exception:  # noqa: BLE001 —— 埋点异常不影响业务
                pass
            root_scope.mark_ok()
            return result
        except AgentError as e:
            state.emit_terminal("agent_error", code=e.code, message=e.message)
            raise
        except StateLoopError as e:
            state.emit_terminal("agent_error", code="NODE_AGENT_STATE_LOOP",
                                message=str(e))
            raise AgentError("NODE_AGENT_STATE_LOOP", str(e)) from None
        except Exception as e:  # noqa: BLE001 —— 统一记录非预期异常
            state.emit_terminal("agent_error", code="NODE_AGENT_FAILED", message=str(e))
            raise
        finally:
            for client in state.clients.values():
                try:
                    client.close()
                except Exception:  # noqa: BLE001 —— 关闭失败不影响节点结果
                    pass
            if state.owns_logger and state.logger is not None:
                state.logger.close()
