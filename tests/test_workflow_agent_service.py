"""画布 Agent 执行语义层：草稿工具、建议单、应用/撤销与并发冲突。

画布 LLM 聊天循环已退役（统一到 agent_chat_service 全局 Agent 对话，
canvas: 工具族经 agent_service.run_agent 通用循环驱动）；本文件保留执行语义层
回归：草稿操作 / 建议单 / 应用-撤销 / 画布浏览器只读工具 / draft 会话状态机
与 draft_view。画布语境授予、裁剪与自动应用见 test_agent_chat_service
（会话键 = agent_<aid>）。
"""
from __future__ import annotations

import copy
import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from bridge import global_variable_service as gvs  # noqa: E402
from bridge import browser_automation as ba  # noqa: E402
from bridge import knowledge_service  # noqa: E402
from bridge import menu_service  # noqa: E402
from bridge import native_browser  # noqa: E402
from bridge import skill_service  # noqa: E402
from bridge import workflow_agent_service as agent  # noqa: E402
from bridge import workflow_service as ws  # noqa: E402

_REPO_ROOT = Path(__file__).resolve().parent.parent


@pytest.fixture
def iso_root(tmp_path):
    ws.set_root(tmp_path)
    menu_service.set_root(tmp_path)
    gvs.set_root(tmp_path)
    yield tmp_path
    ws.set_root(_REPO_ROOT)
    menu_service.set_root(_REPO_ROOT)
    gvs.set_root(_REPO_ROOT)


def _session(wf: dict) -> dict:
    return {
        "workflow_id": wf["id"],
        "workflow_name": wf["name"],
        "base": copy.deepcopy(wf),
        "draft": copy.deepcopy(wf),
        "base_revision": wf["revision"],
        "proposal": None,
        "updated_at": 0,
    }


def _draft_with_end(wf: dict) -> tuple[dict, str, str, str]:
    session = _session(wf)
    draft = session["draft"]
    start_id = next(n["id"] for n in draft["nodes"] if n["type"] == "start")
    delay = agent._op_add_node(draft, {"type": "delay", "data": {"seconds": 2}})
    end = agent._op_add_node(draft, {"type": "end"})
    agent._op_connect(draft, {"source": start_id, "target": delay["node_id"]})
    agent._op_connect(draft, {"source": delay["node_id"], "target": end["node_id"]})
    return session, start_id, delay["node_id"], end["node_id"]


def test_draft_tools_and_diff(iso_root):
    wf = ws.create_workflow("画布工具")
    session = _session(wf)
    draft = session["draft"]
    start_id = next(n["id"] for n in draft["nodes"] if n["type"] == "start")

    added = agent._op_add_node(draft, {"type": "http", "data": {"url": "https://example.com"}})
    node_id = added["node_id"]
    assert agent._find_node(draft, node_id)["data"]["url"] == "https://example.com"

    agent._op_update_node(draft, {"node_id": node_id, "data": {"method": "POST"}})
    assert agent._find_node(draft, node_id)["data"]["method"] == "POST"

    agent._op_connect(draft, {"source": start_id, "target": node_id})
    assert len(draft["edges"]) == 1
    # 重复连接不会产生重复边
    agent._op_connect(draft, {"source": start_id, "target": node_id})
    assert len(draft["edges"]) == 1

    diff = agent._diff(session["base"], draft)
    assert diff["stats"]["added_nodes"] == 1
    assert diff["stats"]["updated_nodes"] == 0
    assert diff["stats"]["added_edges"] == 1
    assert any("新增节点" in item for item in diff["changes"])

    agent._op_disconnect(draft, {"source": start_id, "target": node_id})
    assert draft["edges"] == []
    agent._op_delete_node(draft, {"node_id": node_id})
    assert agent._find_node(draft, node_id) is None


def test_auto_layout_and_variables(iso_root):
    wf = ws.create_workflow("布局")
    session = _session(wf)
    draft = session["draft"]
    end = agent._op_add_node(draft, {"type": "end"})
    agent._op_auto_layout(draft, {})
    start = next(n for n in draft["nodes"] if n["type"] == "start")
    end_node = agent._find_node(draft, end["node_id"])
    assert float(end_node["x"]) >= 80
    assert float(start["x"]) >= 80

    agent._op_set_variables(draft, {"variables": [
        {"name": "city", "type": "string", "value": "上海", "description": "城市"},
    ]})
    assert draft["variables"][0]["name"] == "city"
    with pytest.raises(agent.WorkflowChatError):
        agent._op_set_variables(draft, {"variables": [{"name": "bad-name", "type": "string"}]})


def test_add_note_node_and_layout_preserves_note(iso_root):
    """add_node(type="note") 成功；auto_layout 不改变 note 的 x/y。"""
    wf = ws.create_workflow("便利贴布局")
    session = _session(wf)
    draft = session["draft"]
    start_id = next(n["id"] for n in draft["nodes"] if n["type"] == "start")

    # 添加 note
    note = agent._op_add_node(draft, {"type": "note"})
    note_node = agent._find_node(draft, note["node_id"])
    assert note_node is not None
    assert note_node["type"] == "note"
    assert "content" in note_node["data"]
    assert note_node["data"]["color"] == "purple"
    orig_x, orig_y = note_node["x"], note_node["y"]

    # 添加 end + delay，连线后做 auto_layout
    end = agent._op_add_node(draft, {"type": "end"})
    delay = agent._op_add_node(draft, {"type": "delay", "data": {"seconds": 1}})
    agent._op_connect(draft, {"source": start_id, "target": delay["node_id"]})
    agent._op_connect(draft, {"source": delay["node_id"], "target": end["node_id"]})
    agent._op_auto_layout(draft, {})

    # note 的 x/y 保持不变
    note_after = agent._find_node(draft, note["node_id"])
    assert note_after["x"] == orig_x, "auto_layout 不应改变 note 的 x"
    assert note_after["y"] == orig_y, "auto_layout 不应改变 note 的 y"
    # 非 note 节点被重排
    start_node = next(n for n in draft["nodes"] if n["type"] == "start")
    assert float(start_node["x"]) >= 80, "start 节点应被布局"


def test_finish_proposal_apply_and_undo(iso_root):
    wf = ws.create_workflow("应用建议")
    session, _start, delay_id, _end = _draft_with_end(wf)
    agent._SESSIONS[agent._session_key(wf["id"], "s1")] = session

    result = agent._finish_proposal(session, {"summary": "加入延时节点"})
    assert result["ok"] is True
    proposal_id = result["proposal_id"]
    assert session["proposal"]["diff"]["stats"]["added_nodes"] == 2

    applied = agent.apply_proposal(wf["id"], "s1", proposal_id, wf["revision"])
    assert applied["revision"] == wf["revision"] + 1
    saved = ws.get_workflow(wf["id"])
    assert saved["revision"] == applied["revision"]
    assert any(n["id"] == delay_id for n in saved["nodes"])
    assert applied["snapshot_id"]

    undone = agent.undo_last(wf["id"], expected_revision=saved["revision"])
    assert undone["revision"] == saved["revision"] + 1
    restored = ws.get_workflow(wf["id"])
    assert all(n["id"] != delay_id for n in restored["nodes"])
    # 撤销不会删除原有开始节点
    assert any(n["type"] == "start" for n in restored["nodes"])


def test_apply_rejects_stale_revision(iso_root):
    wf = ws.create_workflow("并发建议")
    session, _start, _delay, _end = _draft_with_end(wf)
    agent._SESSIONS[agent._session_key(wf["id"], "s2")] = session
    result = agent._finish_proposal(session, {"summary": "修改"})
    assert result["ok"] is True

    # 用户在 Agent 生成建议后又保存了画布
    ws.save_workflow(wf, expected_revision=wf["revision"])

    with pytest.raises(agent.WorkflowChatError) as e:
        agent.apply_proposal(wf["id"], "s2", result["proposal_id"], wf["revision"])
    assert e.value.code == "WORKFLOW_CONFLICT"


def test_snapshot_is_not_listed_as_workflow(iso_root):
    wf = ws.create_workflow("快照隔离")
    sid = ws.snapshot_workflow(wf["id"], "agent")
    assert sid
    ids = [item["id"] for item in ws.list_workflows()]
    assert wf["id"] in ids
    assert all(not item_id.startswith(".") for item_id in ids)
    # 快照目录不在工作流列表里
    assert len([p for p in (iso_root / "data" / "workflows").glob("*.json")]) == 1


# ---------------------------------------------------------------- draft 会话状态机
def test_open_chat_session_rebuilds_draft_on_revision_change(iso_root):
    """磁盘 revision 变化：以最新画布重建草稿，丢弃旧草稿。"""
    wf = ws.create_workflow("版本重建")
    first = agent._open_chat_session(wf["id"], "agent_a1", {"mode": "manual"})
    assert first["draft_reset"] is False
    agent._op_add_node(first["session"]["draft"], {"type": "delay", "data": {"seconds": 2}})
    saved = ws.save_workflow(ws.get_workflow(wf["id"]), expected_revision=wf["revision"])

    second = agent._open_chat_session(wf["id"], "agent_a1", {"mode": "manual"})
    assert second["session"]["base_revision"] == saved["revision"]
    # 旧草稿（含未提交节点）已被最新画布替换
    assert second["session"]["draft"] == second["session"]["base"]
    assert len(second["session"]["draft"]["nodes"]) == len(wf["nodes"])


def test_open_chat_session_mode_switch_resets_draft(iso_root):
    """画布模式切换：以本轮读到的磁盘画布重建草稿，旧草稿与旧建议丢弃。"""
    wf = ws.create_workflow("模式切换")
    first = agent._open_chat_session(wf["id"], "s-mode", {"mode": "manual"})
    agent._op_add_node(first["session"]["draft"], {"type": "delay", "data": {"seconds": 1}})

    second = agent._open_chat_session(wf["id"], "s-mode", {"mode": "auto"})
    assert second["draft_reset"] is True
    assert len(second["session"]["draft"]["nodes"]) == len(wf["nodes"])
    saved = ws.get_workflow(wf["id"])
    assert saved["revision"] == wf["revision"]


def test_execute_tool_skill_load(iso_root, monkeypatch):
    """草稿会话技能执行器：只允许加载本会话已启用的技能。"""
    wf = ws.create_workflow("技能会话")
    monkeypatch.setattr(
        agent.skill_service, "get_skill",
        lambda sid: {"id": sid, "name": "审核技能", "description": "审查规范",
                     "content": "完整技能正文", "files": ["ref.md"]})
    session = agent._open_chat_session(
        wf["id"], "s-skill", {"skills": ["review"]})["session"]
    loaded = agent._execute_tool("skill_load", {"id": "review"}, session)
    assert loaded["content"] == "完整技能正文"
    assert loaded["files"] == ["ref.md"]
    with pytest.raises(agent.WorkflowChatError) as e:
        agent._execute_tool("skill_load", {"id": "other"}, session)
    assert e.value.code == "TOOL_SKILL_NOT_ENABLED"


def test_execute_tool_knowledge_search(iso_root, monkeypatch):
    """草稿会话知识库执行器：只检索选中的知识库路径。"""
    wf = ws.create_workflow("知识库会话")
    searched: dict = {}
    monkeypatch.setattr(
        agent.knowledge_service, "list_bases",
        lambda: [{"id": "kb1", "name": "产品库"}, {"id": "kb2", "name": "其他库"}])
    monkeypatch.setattr(
        agent.knowledge_service, "base_paths",
        lambda ids: [f"/kb/{item}" for item in ids])
    monkeypatch.setattr(agent.knowledge_service, "tool_schema", knowledge_service.tool_schema)

    def fake_search(paths, query, top_k=5):
        searched["paths"] = list(paths)
        searched["query"] = query
        return {"query": query, "results": [], "scanned_files": 0, "truncated": False}

    monkeypatch.setattr(agent.knowledge_service, "search", fake_search)

    session = agent._open_chat_session(
        wf["id"], "s-kb", {"knowledge_bases": ["kb1"]})["session"]
    assert session["knowledge_paths"] == ["/kb/kb1"]
    agent._execute_tool("knowledge_search", {"query": "价格"}, session)
    # 只检索选中的知识库
    assert searched["paths"] == ["/kb/kb1"]


def test_execute_canvas_tool_unbound_agent_returns_structured_error(iso_root):
    """会话带 agent 绑定信息但缺 workflow_id：结构化「未绑定工作流」错误，不抛异常。"""
    out = agent.execute_canvas_tool("get_workflow", {"agent_id": "a1"}, {})
    assert out["ok"] is False
    assert "该 Agent 未绑定工作流" in out["error"]
    # 无 agent 绑定信息：通用「未初始化」文案
    out2 = agent.execute_canvas_tool("get_workflow", {}, {})
    assert out2["ok"] is False
    assert out2["error"] == "画布会话未初始化"


def test_execute_canvas_tool_dispatches_to_draft_session(iso_root):
    """canvas_session 完整：定位 draft 会话并复用 _execute_tool。"""
    wf = ws.create_workflow("通用循环执行")
    agent._open_chat_session(wf["id"], "agent_a1", {"mode": "manual"})
    out = agent.execute_canvas_tool(
        "get_workflow",
        {"workflow_id": wf["id"], "session_id": "agent_a1", "agent_id": "a1"}, {})
    assert out["ok"] is True
    assert out["workflow"]["revision"] == wf["revision"]


def test_read_mode_execute_blocks_write_tools(iso_root, monkeypatch):
    """mode=read：读工具放行，写工具与 finish_proposal 被服务端兜底拦截。"""
    wf = ws.create_workflow("只读工具清单")
    session = agent._open_chat_session(
        wf["id"], "s-read", {"mode": "read"})["session"]
    monkeypatch.setattr(native_browser, "has_session", lambda tab: False)
    # 不报 TOOL_READ_ONLY，而是正常的会话缺失结构化结果
    out = agent._execute_tool("get_canvas_page", {}, session)
    assert out["error"] == "CANVAS_PAGE_NO_SESSION"
    with pytest.raises(agent.WorkflowChatError) as e:
        agent._execute_tool("add_node", {"type": "delay"}, session)
    assert e.value.code == "TOOL_READ_ONLY"
    with pytest.raises(agent.WorkflowChatError) as e2:
        agent._execute_tool("finish_proposal", {"summary": "s"}, session)
    assert e2.value.code == "TOOL_READ_ONLY"


def test_manual_and_auto_modes_allow_write_tools(iso_root):
    """manual / auto：写工具放行（只读拦截只发生在 read 模式）。"""
    wf = ws.create_workflow("工具清单各模式")
    for mode in ("manual", "auto"):
        session = agent._open_chat_session(
            wf["id"], f"s-{mode}", {"mode": mode})["session"]
        out = agent._execute_tool(
            "add_node", {"type": "delay", "data": {"seconds": 1}}, session)
        assert out["ok"] is True, mode


def test_draft_view_unbound_workflow_returns_empty(iso_root):
    """未绑定 Agent 的工作流：空建议单、不可撤销，不抛异常。"""
    wf = ws.create_workflow("草稿视图未绑定")
    out = agent.draft_view(wf["id"])
    assert out["agent_id"] == ""
    assert out["session_id"] == ""
    assert out["proposal"] is None
    assert out["can_undo"] is False


def test_draft_view_bound_agent_with_proposal(iso_root):
    """绑定 Agent 的工作流：draft 会话键 agent_<aid>；应用后可撤销。"""
    from bridge import agent_profile_service as aps
    wf = ws.create_workflow("草稿视图绑定")
    doc = aps.create_agent("绑定 Agent")
    saved = aps.save_agent({
        **doc,
        "workflow_id": wf["id"],
        "tools": [f"canvas:{name}" for name in agent.CANVAS_TOOL_NAMES],
    })
    assert saved["workflow_id"] == wf["id"]

    sid = f"agent_{doc['id']}"
    session = agent._open_chat_session(wf["id"], sid, {"mode": "manual"})["session"]
    agent._op_add_node(session["draft"], {"type": "delay", "data": {"seconds": 2}})
    agent._finish_proposal(session, {"summary": "加入延时节点"})

    view = agent.draft_view(wf["id"])
    assert view["agent_id"] == doc["id"]
    assert view["session_id"] == sid
    assert view["proposal"]["summary"] == "加入延时节点"
    assert view["proposal"]["can_apply"] is True
    assert view["can_undo"] is False

    applied = agent.apply_proposal(
        wf["id"], sid, view["proposal"]["id"], int(wf["revision"]))
    assert applied["ok"] is True
    view2 = agent.draft_view(wf["id"])
    # 已应用的建议单不再回传；应用前已写快照，可撤销
    assert view2["proposal"] is None
    assert view2["can_undo"] is True


def test_draft_view_missing_workflow_raises(iso_root):
    with pytest.raises(agent.WorkflowChatError) as e:
        agent.draft_view("no-such-workflow")
    assert e.value.code == "WORKFLOW_NOT_FOUND"


# ---------------------------------------------------------------- 画布浏览器页面只读工具 get_canvas_page


def _canvas_session(iso_root, monkeypatch, has_session: bool = True) -> dict:
    """构造含 workflow_id 的最小会话；默认 mock 画布浏览器会话存在。"""
    wf = ws.create_workflow("画布浏览器页面")
    session = _session(wf)
    monkeypatch.setattr(native_browser, "has_session", lambda tab: has_session)
    return session


def test_get_canvas_page_no_session(iso_root, monkeypatch):
    """会话不存在：结构化 CANVAS_PAGE_NO_SESSION，不抛异常。"""
    session = _canvas_session(iso_root, monkeypatch, has_session=False)
    out = agent._op_get_canvas_page(session["workflow_id"], {})
    assert out["ok"] is False
    assert out["error"] == "CANVAS_PAGE_NO_SESSION"
    assert "画布浏览器未打开" in out["message"]


def test_get_canvas_page_default_outline(iso_root, monkeypatch):
    """会话存在 + 默认 outline：mock eval_js 返回行列表。"""
    session = _canvas_session(iso_root, monkeypatch)
    monkeypatch.setattr(
        ba, "get_page_info",
        lambda tab: {"url": "https://example.com/p", "title": "示例页"})
    monkeypatch.setattr(
        ba, "eval_js",
        lambda tab, script, timeout=30: [
            '1 div #main "欢迎"',
            '  2 span .title "你好"',
        ])
    out = agent._op_get_canvas_page(session["workflow_id"], {})
    assert out["ok"] is True
    assert out["url"] == "https://example.com/p"
    assert out["title"] == "示例页"
    assert out["view"] == "outline"
    assert out["outline"] == ['1 div #main "欢迎"', '  2 span .title "你好"']
    assert "shadow DOM" in out["note"]
    assert "虚拟列表" in out["note"]


def test_get_canvas_page_text_truncates_to_4000_by_default(iso_root, monkeypatch):
    session = _canvas_session(iso_root, monkeypatch)
    monkeypatch.setattr(
        ba, "get_page_info", lambda tab: {"url": "u", "title": "t"})
    long = "a" * 5000
    monkeypatch.setattr(ba, "eval_js", lambda tab, script, timeout=30: long)
    out = agent._op_get_canvas_page(session["workflow_id"], {"view": "text"})
    assert out["ok"] is True
    assert out["text"] == "a" * 4000 + "…"
    assert out["truncated"] is True


def test_get_canvas_page_text_with_selector_uses_extract(iso_root, monkeypatch):
    session = _canvas_session(iso_root, monkeypatch)
    calls: dict = {}

    def fake_extract(tab, selector, mode="text", attr="", timeout=30, **_kw):
        calls.update({"tab": tab, "selector": selector, "mode": mode})
        return {"value": "选定文本"}

    monkeypatch.setattr(ba, "get_page_info", lambda tab: {"url": "u", "title": "t"})
    monkeypatch.setattr(ba, "extract", fake_extract)
    out = agent._op_get_canvas_page(
        session["workflow_id"], {"view": "text", "selector": "#hero"})
    assert out["ok"] is True
    assert out["text"] == "选定文本"
    assert out["truncated"] is False
    assert calls["selector"] == "#hero"
    assert calls["mode"] == "text"
    assert calls["tab"] == f"wf::{session['workflow_id']}"


def test_get_canvas_page_html_default_truncates_to_8000(iso_root, monkeypatch):
    session = _canvas_session(iso_root, monkeypatch)
    monkeypatch.setattr(
        ba, "get_page_info", lambda tab: {"url": "u", "title": "t"})
    long = "<" + "x" * 9000 + ">"
    monkeypatch.setattr(ba, "eval_js", lambda tab, script, timeout=30: long)
    out = agent._op_get_canvas_page(session["workflow_id"], {"view": "html"})
    assert out["ok"] is True
    assert out["html"] == long[:8000] + "…"
    assert out["truncated"] is True


def test_get_canvas_page_html_with_selector_uses_extract(iso_root, monkeypatch):
    session = _canvas_session(iso_root, monkeypatch)
    seen: dict = {}

    def fake_extract(tab, selector, mode="text", attr="", timeout=30, **_kw):
        seen.update({"selector": selector, "mode": mode})
        return {"value": "<i>片段</i>"}

    monkeypatch.setattr(ba, "get_page_info", lambda tab: {"url": "u", "title": "t"})
    monkeypatch.setattr(ba, "extract", fake_extract)
    out = agent._op_get_canvas_page(
        session["workflow_id"], {"view": "html", "selector": ".box"})
    assert out["ok"] is True
    assert out["html"] == "<i>片段</i>"
    assert seen == {"selector": ".box", "mode": "html"}


def test_get_canvas_page_elements_passes_query(iso_root, monkeypatch):
    session = _canvas_session(iso_root, monkeypatch)
    seen: dict = {}

    def fake_pick(tab, query="", limit=50, **_kw):
        seen.update({"tab": tab, "query": query, "limit": limit})
        return [{"i": 1, "tag": "button", "text": "登录", "cls": "btn",
                 "x": 10, "y": 20, "w": 40, "h": 22}]

    monkeypatch.setattr(ba, "get_page_info", lambda tab: {"url": "u", "title": "t"})
    monkeypatch.setattr(ba, "pick_elements", fake_pick)
    out = agent._op_get_canvas_page(
        session["workflow_id"], {"view": "elements", "query": "登录"})
    assert out["ok"] is True
    assert out["view"] == "elements"
    assert out["elements"][0]["text"] == "登录"
    assert "i 为编号" in out["note"]
    assert seen["query"] == "登录"
    assert seen["limit"] == 50
    assert seen["tab"] == f"wf::{session['workflow_id']}"


def test_get_canvas_page_max_chars_honored(iso_root, monkeypatch):
    session = _canvas_session(iso_root, monkeypatch)
    monkeypatch.setattr(
        ba, "get_page_info", lambda tab: {"url": "u", "title": "t"})
    long = "z" * 300
    monkeypatch.setattr(ba, "eval_js", lambda tab, script, timeout=30: long)
    out = agent._op_get_canvas_page(
        session["workflow_id"], {"view": "text", "max_chars": 100})
    assert out["text"] == "z" * 100 + "…"
    assert out["truncated"] is True
    out2 = agent._op_get_canvas_page(
        session["workflow_id"], {"view": "html", "max_chars": 50})
    assert out2["html"] == "z" * 50 + "…"
    assert out2["truncated"] is True


def test_get_canvas_page_get_page_info_error(iso_root, monkeypatch):
    """get_page_info 抛 BrowserAutomationError → 结构化错误，不向上抛。"""
    session = _canvas_session(iso_root, monkeypatch)

    def boom(tab):
        raise ba.BrowserAutomationError("BROWSER_UI_TIMEOUT", "UI 线程超时")

    monkeypatch.setattr(ba, "get_page_info", boom)
    out = agent._op_get_canvas_page(session["workflow_id"], {})
    assert out["ok"] is False
    assert out["error"] == "BROWSER_UI_TIMEOUT"
    assert out["message"] == "UI 线程超时"


def test_get_canvas_page_eval_js_error_returns_structured(iso_root, monkeypatch):
    """outline 视图 eval_js 抛错 → 结构化错误，不抛异常。"""
    session = _canvas_session(iso_root, monkeypatch)
    monkeypatch.setattr(ba, "get_page_info", lambda tab: {"url": "u", "title": "t"})

    def bad_eval(tab, script, timeout=30):
        raise ba.BrowserAutomationError("JS_ERROR", "脚本异常")

    monkeypatch.setattr(ba, "eval_js", bad_eval)
    out = agent._op_get_canvas_page(session["workflow_id"], {"view": "outline"})
    assert out["ok"] is False
    assert out["error"] == "JS_ERROR"
    assert out["message"] == "脚本异常"


def test_get_canvas_page_bad_view(iso_root, monkeypatch):
    session = _canvas_session(iso_root, monkeypatch)
    out = agent._op_get_canvas_page(session["workflow_id"], {"view": "bogus"})
    assert out["ok"] is False
    assert out["error"] == "BAD_VIEW"


# ---------------------------------------------------------------- 画布浏览器状态行
def test_canvas_browser_status_line_open(iso_root, monkeypatch):
    """会话存在：状态行注入「画布浏览器当前页面」。"""
    wf = ws.create_workflow("浏览器状态打开态")
    monkeypatch.setattr(
        native_browser, "has_session",
        lambda tab: tab == f"wf::{wf['id']}")
    monkeypatch.setattr(
        ba, "get_page_info",
        lambda tab: {"url": "https://chat.example.com", "title": "Chat"})
    line = agent._canvas_browser_status_line(wf["id"])
    assert "画布浏览器当前页面：Chat https://chat.example.com" in line


def test_canvas_browser_status_line_closed(iso_root, monkeypatch):
    """会话不存在：状态行注入「画布浏览器未打开」。"""
    wf = ws.create_workflow("浏览器状态未打开")
    monkeypatch.setattr(native_browser, "has_session", lambda tab: False)
    line = agent._canvas_browser_status_line(wf["id"])
    assert "画布浏览器未打开" in line


def test_canvas_browser_status_line_read_failure_degrades(iso_root, monkeypatch):
    """get_page_info 异常时降级为未打开文案，不阻断状态行构建。"""
    wf = ws.create_workflow("浏览器状态读失败")
    monkeypatch.setattr(native_browser, "has_session", lambda tab: True)

    def boom(tab):
        raise ba.BrowserAutomationError("BROWSER_UI_TIMEOUT", "超时")

    monkeypatch.setattr(ba, "get_page_info", boom)
    line = agent._canvas_browser_status_line(wf["id"])
    assert "画布浏览器未打开" in line


# ---------------------------------------------------------------- 画布工具族条目
def test_canvas_tool_entry_and_readonly_set():
    """canvas_tool_entry 复用 TOOLS 定义；CANVAS_READONLY_TOOLS 只含读工具。"""
    entry = agent.canvas_tool_entry("add_node")
    assert entry["kind"] == "canvas"
    assert entry["canvas"] == "add_node"
    assert entry["schema"]["function"]["name"] == "add_node"
    with pytest.raises(agent.WorkflowChatError):
        agent.canvas_tool_entry("not_a_tool")
    assert "finish_proposal" not in agent.CANVAS_READONLY_TOOLS
    assert "get_canvas_page" in agent.CANVAS_READONLY_TOOLS


def test_canvas_preamble_modes():
    for mode, marker in (
        ("read", "只读模式"),
        ("auto", "自动应用"),
        ("manual", "用户点击应用"),
    ):
        assert marker in agent.canvas_preamble(mode)
