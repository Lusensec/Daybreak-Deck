"""工作流节点 schema 单一来源。

后端校验、Agent 工具与前端节点面板都从这里取节点定义，避免三处各写一份
默认参数后逐渐漂移。前端 TS 由 ``python -m bridge.node_schema`` 生成，
生成文件为 ``web/src/features/workflow/nodeSchema.generated.ts``；
``tests/test_node_schema.py`` 会校验生成文件与这里保持一致。
"""
from __future__ import annotations

import json
from pathlib import Path

_CATEGORIES = ("preferred", "system", "tool", "ai", "browser")

# ---- 内置工具清单（Agent 档案 / 工作流 Agent 节点的默认勾选）----
# 与 agent_service._BUILTIN_TOOLS 注册表对账（tests/test_node_schema.py）：
# 注册表里的每个 builtin 必须出现在 DEFAULT 或 OPTIONAL 两份之一，新增工具漏登记即测试红。
#
# 默认勾选：读取/查询与通用执行类（手动审批策略下无逐次确认打扰）
_BUILTIN_DEFAULT_TOOLS = [
    "builtin:run_command",
    "builtin:read_file",
    "builtin:write_file",
    "builtin:list_files",
    "builtin:http_request",
]
# 可选工具：新建 Agent 默认不勾选，按需在白名单显式开启（有意排除，非遗漏）：
#  - save_memory：记忆默认走 auto_memory 自动沉淀；且其在手动审批策略下每次调用都要弹窗确认
#  - pick_file：弹原生文件选择对话框的交互型工具，默认不带、需要时再开
#  - ask_user：反问工具，仅全局 Agent 对话挂载（before_tool 钩子拦截），工作流 Agent 节点不挂载
_BUILTIN_OPTIONAL_TOOLS = [
    "builtin:save_memory",
    "builtin:pick_file",
    "builtin:ask_user",
    "builtin:interrupt",
]


# 节点顺序同时决定前端添加面板的展示顺序。
NODE_SCHEMA: list[dict] = [
    {
        "type": "plugin", "label": "插件", "category": "preferred",
        "default_data": {"plugin_id": "", "tool": "", "inputs": {}, "output_types": {}},
    },
    {
        "type": "agent", "label": "Agent", "category": "preferred",
        "default_data": {
            "agent_id": "",
            "prompt": "", "system_prompt": "", "model": "", "base_url": "", "api_key": "",
            "temperature": 0.7, "max_tokens": 65536, "max_input_tokens": 456704,
            "reasoning_effort": "", "max_steps": 20, "timeout": 300, "tool_params": {},
            "tools": [
                *_BUILTIN_DEFAULT_TOOLS,
                "browser:browser_open", "browser:browser_wait", "browser:browser_click",
                "browser:browser_input", "browser:browser_extract", "browser:browser_js",
                "browser:browser_screenshot", "browser:browser_upload_file",
                "browser:browser_set_clipboard",
            ],
            "knowledge": [], "knowledge_bases": [], "skills": [], "workspace": "",
        },
    },
    {
        "type": "workflow", "label": "工作流", "category": "preferred",
        "default_data": {
            "workflow_id": "", "workflow_name": "", "inputs": [],
            "output_types": {}, "timeout": 600,
        },
    },
    {
        "type": "start", "label": "开始", "category": "system",
        "default_data": {"variables": []},
    },
    {
        "type": "end", "label": "结束", "category": "system",
        "default_data": {"return_mode": "vars", "return_items": []},
    },
    {
        "type": "code", "label": "代码运行", "category": "system",
        "default_data": {
            "language": "javascript",
            "code": """async function main() {
    // 构建输出对象
    const ret = {
        "key0": params.input + params.input, // 拼接两次入参 input 的值
        "key1": ["hello", "world"], // 输出一个数组
        "key2": { // 输出一个Object
            "key21": "hi"
        },
    };

    return ret;
}""",
            "timeout": 30,
            "input_vars": [{"name": "input", "type": "string", "value": ""}],
            "output_vars": [
                {"name": "key0", "type": "string"},
                {"name": "key1", "type": "array"},
                {
                    "name": "key2", "type": "object",
                    "children": [{"name": "key21", "type": "string"}],
                },
            ],
        },
    },
    {
        "type": "if", "label": "IF 选择器", "category": "system",
        "default_data": {"left": "", "operator": "==", "right": "", "max_retries": 5},
    },
    {
        "type": "error", "label": "异常分支", "category": "system",
        "default_data": {},
    },
    {
        "type": "loop", "label": "循环", "category": "system",
        "default_data": {
            "loop_type": "array", "items": "", "count": 1, "max_iterations": 100,
            "body": {"nodes": [], "edges": []},
        },
    },
    {
        "type": "batch", "label": "批处理", "category": "system",
        "default_data": {"items": "", "concurrency": 3, "body": {"nodes": [], "edges": []}},
    },
    {
        "type": "aggregate", "label": "变量聚合", "category": "system",
        "default_data": {"items": [{"name": "Group1", "value": ""}]},
    },
    {
        "type": "async_task", "label": "异步任务", "category": "system",
        "default_data": {"timeout": 60, "body": {"nodes": [], "edges": []}},
    },
    {
        # 运行时扇出：按 items 动态并发调度子 Agent / 浏览器自动化 / 子流程，
        # 子任务状态与结果按 index 聚合到节点输出（见 workflow_service._run_fanout_node）
        "type": "fanout", "label": "并行扇出", "category": "system",
        "default_data": {
            "mode": "agent", "items": "", "concurrency": 3, "timeout": 120,
            "allow_partial": False,
            "agent_id": "", "prompt": "", "system_prompt": "", "model": "", "base_url": "",
            "url": "", "steps": [],
            "extract_selector": "", "extract_mode": "text", "extract_attr": "",
            "screenshot": False, "full_page": False,
            "body": {"nodes": [], "edges": []},
        },
    },
    # 便利贴：纯注释节点，不连线、不执行、不参与自动布局；子画布禁用
    # width/height：卡片尺寸（width 默认 240；height=0 表示自动高度随内容全展开，
    # 显式设值后内容超出时内部滚动）；右下角拖拽手柄调整，落盘到节点 data
    {
        "type": "note", "label": "便利贴", "category": "system",
        "default_data": {"content": "", "color": "purple", "width": 240, "height": 0},
    },
    # 分组容器：纯画布组织节点，不连线、不执行、不参与自动布局；子画布禁用
    {
        "type": "group", "label": "分组", "category": "system",
        "default_data": {"label": "分组", "width": 520, "height": 360},
    },
    {
        "type": "tool", "label": "工具", "category": "tool",
        "default_data": {"menu": "", "name": ""},
    },
    {
        "type": "command", "label": "命令", "category": "tool",
        "default_data": {"command": "", "cwd": "", "timeout": 30},
    },
    {
        "type": "http", "label": "HTTP 请求", "category": "tool",
        "default_data": {"method": "GET", "url": "", "headers": "", "body": "", "timeout": 15},
    },
    {
        "type": "delay", "label": "延时", "category": "tool",
        "default_data": {"seconds": 1},
    },
    {
        "type": "llm", "label": "AI 对话", "category": "ai",
        "default_data": {
            "prompt": "", "system_prompt": "", "attachments": [], "model": "",
            "temperature": 0.7, "max_input_tokens": 0, "max_tokens": 2048,
            "reasoning_effort": "", "base_url": "", "api_key": "", "timeout": 120,
        },
    },
    {
        "type": "image_ai", "label": "图片模型", "category": "ai",
        "default_data": {
            "prompt": "", "model": "", "size": "1024x1024", "n": 1,
            "base_url": "", "api_key": "", "timeout": 180,
        },
    },
    {
        "type": "video_ai", "label": "视频模型", "category": "ai",
        "default_data": {
            "prompt": "", "model": "", "size": "1280x720", "seconds": 4,
            "base_url": "", "api_key": "", "timeout": 600,
        },
    },
    {
        "type": "audio_ai", "label": "音频模型", "category": "ai",
        "default_data": {
            "text": "", "voice": "alloy", "format": "mp3", "model": "",
            "base_url": "", "api_key": "", "timeout": 180,
        },
    },
    {
        "type": "browser_open", "label": "打开网页", "category": "browser",
        "default_data": {"url": "", "timeout": 30},
    },
    {
        "type": "browser_wait", "label": "等待元素", "category": "browser",
        "default_data": {"selector": "", "timeout": 15, "visible": True},
    },
    {
        "type": "browser_click", "label": "点击元素", "category": "browser",
        "default_data": {"selector": "", "timeout": 15, "use_cdp": False},
    },
    {
        "type": "browser_input", "label": "输入文本", "category": "browser",
        "default_data": {"selector": "", "text": "", "timeout": 15},
    },
    {
        "type": "browser_extract", "label": "提取内容", "category": "browser",
        "default_data": {"selector": "", "mode": "text", "attr": "", "timeout": 15},
    },
    {
        "type": "browser_js", "label": "执行 JS", "category": "browser",
        "default_data": {"script": "", "timeout": 15},
    },
    {
        "type": "browser_screenshot", "label": "截图", "category": "browser",
        "default_data": {"full_page": False},
    },
]

# 运行前必填项：保存阶段不拦截，运行前由 validate_workflow(check_tools=True) 校验。
NODE_REQUIRED_FIELDS: dict[str, tuple[tuple[str, str], ...]] = {
    "llm": (("model", "模型"), ("base_url", "接口地址")),
    "agent": (("prompt", "任务提示词"), ("model", "模型"), ("base_url", "接口地址")),
    "http": (("url", "URL"),),
    "command": (("command", "命令"),),
    "code": (("code", "代码"),),
    "workflow": (("workflow_id", "目标工作流"),),
    "image_ai": (("prompt", "提示词"),),
    "video_ai": (("prompt", "提示词"),),
    "audio_ai": (("text", "文本"),),
    "browser_open": (("url", "URL"),),
    "browser_wait": (("selector", "选择器"),),
    "browser_click": (("selector", "选择器"),),
    "browser_input": (("selector", "选择器"),),
    "browser_extract": (("selector", "选择器"),),
    "browser_js": (("script", "脚本"),),
}

NODE_ORDER: list[str] = [item["type"] for item in NODE_SCHEMA]

_BY_TYPE = {item["type"]: item for item in NODE_SCHEMA}


def node_types() -> list[str]:
    return list(NODE_ORDER)


def get_node(type_name: str) -> dict | None:
    return _BY_TYPE.get(str(type_name or ""))


def default_data(type_name: str) -> dict:
    item = get_node(type_name)
    return dict(item["default_data"]) if item else {}


def as_api() -> dict:
    """返回给前端 / Agent 的完整 schema。"""
    return {
        "nodes": [
            {
                "type": item["type"],
                "label": item["label"],
                "category": item["category"],
                "default_data": item["default_data"],
                "required_fields": [
                    {"name": name, "label": label}
                    for name, label in NODE_REQUIRED_FIELDS.get(item["type"], ())
                ],
            }
            for item in NODE_SCHEMA
        ],
        "order": list(NODE_ORDER),
    }


def _indent_json(value, level: int) -> str:
    text = json.dumps(value, ensure_ascii=False, indent=2)
    pad = "  " * level
    return "\n".join(pad + line if line else line for line in text.splitlines())


def render_typescript() -> str:
    """生成前端可直接 import 的 TS 文件内容。"""
    items = []
    for item in NODE_SCHEMA:
        items.append(
            "  {\n"
            f'    type: {json.dumps(item["type"], ensure_ascii=False)},\n'
            f'    label: {json.dumps(item["label"], ensure_ascii=False)},\n'
            f'    category: {json.dumps(item["category"], ensure_ascii=False)},\n'
            "    defaultData: "
            + _indent_json(item["default_data"], 2).lstrip()
            + ",\n"
            "  },"
        )
    required = {
        key: [[name, label] for name, label in value]
        for key, value in NODE_REQUIRED_FIELDS.items()
    }
    return (
        "/* eslint-disable */\n"
        "// AUTO-GENERATED by bridge/node_schema.py. Do not edit manually.\n"
        "// 修改节点默认参数或必填项后，运行 `python -m bridge.node_schema` 重新生成。\n"
        "\n"
        'export type NodeCategory = "preferred" | "system" | "tool" | "ai" | "browser";\n'
        "\n"
        "export interface NodeSchemaItem {\n"
        "  type: string;\n"
        "  label: string;\n"
        "  category: NodeCategory;\n"
        "  defaultData: Record<string, unknown>;\n"
        "}\n"
        "\n"
        "export const NODE_SCHEMA: NodeSchemaItem[] = [\n"
        + "\n".join(items)
        + "\n];\n\n"
        "export const NODE_ORDER = "
        + _indent_json(NODE_ORDER, 0)
        + " as string[];\n\n"
        "export const NODE_REQUIRED_FIELDS: Record<string, [string, string][]> = "
        + _indent_json(required, 0)
        + ";\n"
    )


GENERATED_PATH = (
    Path(__file__).resolve().parent.parent
    / "web" / "src" / "features" / "workflow" / "nodeSchema.generated.ts"
)


def write_generated(path: Path | None = None) -> Path:
    target = path or GENERATED_PATH
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(render_typescript(), encoding="utf-8")
    return target


if __name__ == "__main__":
    print(write_generated())
