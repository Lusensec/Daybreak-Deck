"""沙箱预览启动器：把全部服务数据根切到独立的 .sandbox/ 目录并灌入演示 Agent/分组，
复用 bridge.main 的完整 bootstrap（菜单/导航/token/HTTP 服务），仅用于确认 UI 效果。

与生产隔离的三点保证：
  1. 所有 service 的 project_root 覆写到 <repo>/.sandbox（可经 DAYBREAK_SANDBOX_ROOT 改址）；
  2. 只把生产 config/ 做一次**只读拷贝**进沙箱（菜单/导航与线上一致），绝不改动生产 config/；
  3. 演示 Agent/分组只写进 .sandbox/data/agents/，生产 data/agents/ 完全不受影响。

用法（开发态，服务形态、不弹原生窗口）：
    python -m bridge.sandbox
浏览器打开打印出的 http://127.0.0.1:<port>/ 后点顶部「Agent」→ 全部 Agent 即可看到分组效果。
"""
from __future__ import annotations

import os
import shutil
from pathlib import Path

# 需要覆写数据根的全部服务（各自持有独立 _PROJECT_ROOT + set_root）
from . import (workflow_service, menu_service, settings_service, knowledge_service,
               llm_service, memory_service, subagent_service, global_variable_service,
               shortcut_service, mcp_service, mcp_client, update_service,
               browser_profile_service, browser_extension_service, agent_profile_service)

_REPO_ROOT = Path(__file__).resolve().parent.parent
_ROOTS = (workflow_service, menu_service, settings_service, knowledge_service, llm_service,
          memory_service, subagent_service, global_variable_service, shortcut_service,
          mcp_service, mcp_client, update_service, browser_profile_service,
          browser_extension_service)


def _sandbox_root() -> Path:
    root = Path(os.environ.get("DAYBREAK_SANDBOX_ROOT") or (_REPO_ROOT / ".sandbox"))
    root.mkdir(parents=True, exist_ok=True)
    return root


def _copy_config(root: Path) -> None:
    """只读拷贝生产 config/ → 沙箱 config/（菜单/导航与线上一致；不改动生产）。"""
    prod = _REPO_ROOT / "config"
    dst = root / "config"
    if prod.is_dir() and not dst.exists():
        shutil.copytree(prod, dst)


def _seed(root: Path) -> None:
    """灌入演示分组 + Agent + 工作流分组 + 工作流（各自幂等）。"""
    # ---- Agent 分组 ----
    if not (root / "data" / "agents" / "_groups.json").exists():
        agent_specs = [
            ("内容创作", "#5B8DEF", ["小红书助手", "公众号助手", "短视频脚本"]),
            ("效率工具", "#22C55E", ["周报生成", "会议纪要整理"]),
            ("代码助手", "#F59E0B", ["Code Review", "单元测试"]),
        ]
        for gname, color, members in agent_specs:
            g = agent_profile_service.create_group(gname, color)
            for name in members:
                doc = agent_profile_service.create_agent(name)
                agent_profile_service.save_agent(
                    {**doc, "folder_id": g["id"], "description": f"{gname} · {name}"})
        for name in ("通用助理", "生活助手"):
            agent_profile_service.create_agent(name)

    # ---- 工作流分组 ----
    if not (root / "data" / "workflows" / "_groups.json").exists():
        wf_specs = [
            ("数据管道", "#8B5CF6", ["ETL 清洗", "报表汇总", "数据同步"]),
            ("内容发布", "#EC4899", ["多平台分发", "定时推送"]),
            ("运维监控", "#14B8A6", ["日志巡检", "告警聚合"]),
        ]
        for gname, color, members in wf_specs:
            g = workflow_service.create_group(gname, color)
            for name in members:
                doc = workflow_service.create_workflow(name)
                workflow_service.save_workflow({**doc, "folder_id": g["id"]})
        for name in ("临时流程",):
            workflow_service.create_workflow(name)


def main() -> None:
    root = _sandbox_root()
    _copy_config(root)
    for m in _ROOTS:
        if hasattr(m, "set_root"):
            m.set_root(root)
    _seed(root)
    print(f"[sandbox] 数据根 = {root}（生产 data/ 与 config/ 不受影响）")
    from .main import main as _run_main
    _run_main()


if __name__ == "__main__":
    main()
