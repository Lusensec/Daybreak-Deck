"""画布能力资产 seed：启动时幂等创建画布技能 / 知识条目 / 预置画布助手 Agent。

固定 ID（canvas_manual / canvas_knowledge / canvas_assistant）保证可引用与幂等；
已存在则跳过，用户删除后不自动复活。

画布助手定位为「示例 Agent」：绑定工作流后即可凭自己的技能/记忆/知识操作画布；
不绑定工作流，绑定由用户在 Agent 设置区自选。
"""
from __future__ import annotations

from . import agent_profile_service, knowledge_service, node_schema
from . import skill_service, workflow_agent_service

CANVAS_SKILL_ID = "canvas_manual"
CANVAS_KNOWLEDGE_ID = "canvas_knowledge"
CANVAS_AGENT_ID = "canvas_assistant"

# 预置「画布助手」文案（示例 Agent，不绑工作流）；存量档案一次性字段对齐时复用
_CANVAS_AGENT_DESCRIPTION = (
    "示例 Agent：绑定工作流后，它就能凭自己的技能/记忆/知识操作画布")
_CANVAS_AGENT_PROMPT = (
    "你是 Daybreak 工作流画布专家。你熟悉 Daybreak 工作流画布，"
    "按用户目标给出最合理的节点/连线/参数方案，操作前核对 get_node_schema，"
    "完成后 validate_draft 校验并 finish_proposal 提交；"
    "回复简洁中文，先说改了什么，再说结果或需要用户补充什么。")

# 技能「画布操作手册」正文：标准作业流 / 参数经验 / 布局习惯 / 常见错误排查。
# 注意：不含节点 schema 生成数据，节点类型与字段以 get_node_schema 工具为准。
_CANVAS_MANUAL_BODY = """# 画布操作手册

## 标准作业流（读 → 定位 → 改 → 布局 → 校验 → 提交）

1. 读现状：先 get_workflow 看现有节点、连线与变量；需要节点类型与字段时调 get_node_schema
   （节点类型与字段只能使用其中真实存在的，不要虚构）。
2. 定位：根据用户目标确定要新增/修改哪些节点与连线；需求不明确时只问一个最小澄清问题。
3. 修改：add_node（不传 data 用该类型默认参数，data 做一层覆盖）、update_node（data 一层合并）、
   connect_nodes（重复连线返回已有连线）、delete_node（连带删除其连线）、set_variables（整体替换
   变量列表，注意保留仍被引用的变量名）；改动较大时最后 auto_layout 理顺位置。
4. 校验：调用 validate_draft，按返回的 errors 列表逐条修到通过。
5. 提交：finish_proposal（summary 用中文概括本次修改）。manual 模式由用户点击应用生效；
   auto 模式校验通过后系统自动应用并创建快照。校验通过前不要声称已修改画布。

## 参数填写经验

- http：url 必填；method 缺省 GET；请求体为 JSON 字符串；
- llm：提示词必填；模型跟随全局 AI 模型配置，不要虚构模型名；
- code：写有效 Python，输入输出走变量约定；
- browser_*：选择器用 get_canvas_page 在画布浏览器当前页面里查找（outline 找元素、
  elements 配合 query 过滤），不要凭空猜；
- delay：seconds 为数字；
- 节点类型不确定时用 get_node_schema 核对必填字段，再补 data。

## 布局习惯

- start 在左、end 在右；按功能分层横向摆放；
- 重叠或手动改过位置时调用 auto_layout（按拓扑层级重摆，note 节点不移动）。

## 常见错误排查

- 「节点类型不存在」：对照 get_node_schema 检查拼写；
- 「必填字段缺失」：update_node 补 data（字段名以 get_node_schema 为准）；
- 「连线失败」：source/target 必须是 get_workflow 中存在的 node_id；
- 「变量引用错误」：set_variables 是整体替换，先查现有引用再写；
- 「校验不过」：逐条按 validate_draft 的 errors 修复，确实无法补齐时在回复里说明。
"""


def _canvas_knowledge_text() -> str:
    """按 node_schema 分类生成 29 种节点的一遍性选型导读（静态写入一次）。

    节点字段的精确保留给 get_node_schema 工具，本文档只做快速选型。"""
    api = node_schema.as_api()
    groups: dict = {}
    for item in api.get("nodes") or []:
        groups.setdefault(str(item.get("category") or "other"), []).append(item)
    category_advice = {
        "preferred": ("有现成能力优先选插件；需要多步推理/工具编排的任务用 Agent；"
                      "复用已维护好的子流程用工作流节点。"),
        "system": ("start/end 是流程端点；分支与重复用 if/loop/batch；"
                   "轻量计算用代码运行；便利贴与分组只做组织，不参与执行。"),
        "tool": ("接外部 API 用 HTTP；跑本地脚本用命令；节奏控制用延时；"
                 "通用工具节点配合平台工具执行。"),
        "ai": ("文本对话/推理用 AI 对话；图片、视频、音频生成按模态选对应模型节点。"),
        "browser": ("标准网页自动化序列：打开 → 等待 → 点击/输入/提取；"
                    "复杂交互用执行 JS；需要核对页面状态时截图。"),
    }
    lines = [
        "# 画布节点选型导读",
        "",
        f"（按 {len(api.get('nodes') or [])} 种节点类型的分类一遍性导读；"
        "节点字段的精确内容以 get_node_schema 工具为准，本文档只帮快速选型。）",
        "",
    ]
    for category, items in groups.items():
        names = "、".join(f"{str(item.get('label') or '')}（{item.get('type')}）"
                          for item in items)
        advice = category_advice.get(category) or "按需选用，字段以 get_node_schema 为准。"
        lines.append(f"## 分类：{category}")
        lines.append(f"- 包含节点：{names}")
        lines.append(f"- 选型建议：{advice}")
        lines.append("")
    return "\n".join(lines).strip() + "\n"


def _seed_skill() -> None:
    """技能「画布操作手册」（固定 id canvas_manual）；目录已存在则跳过。"""
    folder = skill_service.skills_dir() / CANVAS_SKILL_ID
    if folder.exists():
        return
    skill_service.save_skill({
        "id": CANVAS_SKILL_ID,
        "name": "画布操作手册",
        "description": "工作流画布节点的标准作业流、参数填写经验、布局习惯与常见错误排查",
        "body": _CANVAS_MANUAL_BODY,
    })


def _seed_knowledge() -> None:
    """知识条目「画布节点选型导读」（固定 id canvas_knowledge，本地库 data/knowledge/）；
    已注册则跳过，文件缺失时补写。"""
    known = {str(item.get("id") or ""): item
             for item in knowledge_service.list_bases() if isinstance(item, dict)}
    folder = knowledge_service.knowledge_dir() / CANVAS_KNOWLEDGE_ID
    file_name = "画布节点选型导读.md"
    if CANVAS_KNOWLEDGE_ID not in known:
        folder.mkdir(parents=True, exist_ok=True)
        target = folder / file_name
        if not target.exists():
            target.write_text(_canvas_knowledge_text(), encoding="utf-8")
        knowledge_service.save_base({
            "id": CANVAS_KNOWLEDGE_ID,
            "name": "画布节点选型导读",
            "description": "按分类的 29 种节点选型导读（字段以 get_node_schema 为准）",
            "path": str(folder),
        })
    else:
        target = folder / file_name
        if target.parent.is_dir() and not target.exists():
            target.write_text(_canvas_knowledge_text(), encoding="utf-8")


def _seed_agent() -> None:
    """预置 Agent「画布助手」（固定 id canvas_assistant，示例 Agent，不绑工作流）。

    - 文件不存在：创建（结构对齐 agent_profile_service.create_agent）；
    - 文件已存在但缺 workflow_id 字段：一次性字段对齐（补 "" 并更新示例文案，
      revision+1，_atomic_write 原子写；对齐后不再覆盖用户修改）；
    - 字段已对齐：跳过（用户删除后不复活）。"""
    path = agent_profile_service._path_for(CANVAS_AGENT_ID)
    if path.exists():
        try:
            doc = agent_profile_service._load(path)
        except agent_profile_service.AgentProfileError:
            return  # 损坏文件交由主流程报错，seed 不动它
        if "workflow_id" in doc:
            return
        aligned = {
            **doc,
            "version": 1,
            "revision": agent_profile_service._revision_of(doc) + 1,
            "id": CANVAS_AGENT_ID,
            "workflow_id": "",
            "description": _CANVAS_AGENT_DESCRIPTION,
            "system_prompt": _CANVAS_AGENT_PROMPT,
            "updated_at": agent_profile_service._now(),
        }
        agent_profile_service._atomic_write_json(path, aligned)
        return
    doc = agent_profile_service._normalize({
        "name": "画布助手",
        "description": _CANVAS_AGENT_DESCRIPTION,
        "system_prompt": _CANVAS_AGENT_PROMPT,
        "mode": "auto",
        "auto_memory": True,
        # 画布语境工具族：授予条件 = 档案勾 canvas: 条目 且 绑定 workflow_id
        # （agent_chat_service 画布语境路径按 canvas_mode 裁剪），示例 Agent 不绑工作流
        "tools": [f"canvas:{name}" for name in workflow_agent_service.CANVAS_TOOL_NAMES],
        "skills": [CANVAS_SKILL_ID],
        "knowledge_bases": [CANVAS_KNOWLEDGE_ID],
    })
    now = agent_profile_service._now()
    agent_profile_service._atomic_write_json(path, {
        "version": 1,
        "revision": 1,
        "id": CANVAS_AGENT_ID,
        **doc,
        "created_at": now,
        "updated_at": now,
    })


def ensure_canvas_assets() -> None:
    """启动时调用：幂等 seed 画布技能 / 知识条目 / 预置 Agent。

    单项失败只告警不阻断服务启动（seed 属增强能力，非启动依赖）。"""
    for step in (_seed_skill, _seed_knowledge, _seed_agent):
        try:
            step()
        except Exception as e:  # noqa: BLE001 —— seed 失败不影响主流程
            print(f"[bridge] 画布能力资产 seed 失败（{step.__name__}）：{e}")
