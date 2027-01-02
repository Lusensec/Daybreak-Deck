"""tests/test_workflow_service.py：工作流存储 CRUD 与图校验（tmp_path 隔离）。

覆盖：
  - 创建/读取/列表/重命名/删除（含截图目录清理）
  - 原子写后无临时文件残留、created_at 保留
  - 非法 id 拒绝（防目录穿越）、不存在的工作流
  - 图校验：环、缺开始节点、重复节点 id、悬空边
  - 工具引用不存在（check_tools=True / False 两种）

运行：python -m pytest tests/test_workflow_service.py -q
"""
from __future__ import annotations

import io
import json
import subprocess
import sys
import time
import urllib.error
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from bridge import menu_service  # noqa: E402
from bridge import global_variable_service as gvs  # noqa: E402
from bridge import workflow_service as ws  # noqa: E402

_REPO_ROOT = Path(__file__).resolve().parent.parent


@pytest.fixture
def iso_root(tmp_path):
    """隔离项目根：工作流目录 + 工具配置都落在临时目录。"""
    ws.set_root(tmp_path)
    menu_service.set_root(tmp_path)
    gvs.set_root(tmp_path)
    cfg_dir = tmp_path / "config"
    cfg_dir.mkdir(parents=True, exist_ok=True)
    (cfg_dir / "config.json").write_text(json.dumps({
        "红队": {
            "menu_color": "#f00",
            "navigation_bar_name": {
                "首页": [{"工具名称": "nmap", "工具路径": "nmap.exe",
                          "启动方式": "直接打开", "工具命令": ""}],
                "扫描": [{"工具名称": "scan", "工具路径": "scan.exe",
                          "启动方式": "直接打开", "工具命令": ""}],
            },
        }
    }, ensure_ascii=False), encoding="utf-8")
    yield tmp_path
    ws.set_root(_REPO_ROOT)
    menu_service.set_root(_REPO_ROOT)
    gvs.set_root(_REPO_ROOT)


def _node(nid: str, ntype: str = "end", **data) -> dict:
    return {"id": nid, "type": ntype, "x": 0, "y": 0, "data": data}


def _wf(nodes: list, edges: list, wid: str = "abc123") -> dict:
    return {
        "version": 1, "id": wid, "name": "测试流程",
        "nodes": nodes, "edges": edges,
        "viewport": {"x": 0, "y": 0, "zoom": 1},
        "created_at": "", "updated_at": "",
    }


def _tool_wf(menu: str = "红队", name: str = "nmap") -> dict:
    return _wf(
        [_node("s", "start"), _node("t", "tool", menu=menu, name=name), _node("e", "end")],
        [{"id": "e1", "source": "s", "target": "t"},
         {"id": "e2", "source": "t", "target": "e"}],
    )


# ---- CRUD ----
def test_create_get(iso_root):
    wf = ws.create_workflow("我的流程")
    assert wf["version"] == 1
    assert wf["name"] == "我的流程"
    assert (iso_root / "data" / "workflows" / f"{wf['id']}.json").is_file()

    got = ws.get_workflow(wf["id"])
    assert got["name"] == "我的流程"
    assert len(got["nodes"]) == 2
    start = got["nodes"][0]
    assert start["type"] == "start"
    assert (start["x"], start["y"]) == (120, 120)
    end = got["nodes"][1]
    assert end["type"] == "end"
    assert got["edges"] == []
    assert got["viewport"] == {"x": 0, "y": 0, "zoom": 1}


def test_list(iso_root):
    a = ws.create_workflow("A")
    b = ws.create_workflow("B")
    items = ws.list_workflows()
    assert {i["id"] for i in items} == {a["id"], b["id"]}
    by_id = {i["id"]: i for i in items}
    assert by_id[a["id"]]["name"] == "A"
    assert all(i["node_count"] == 2 for i in items)


def test_rename(iso_root):
    wf = ws.create_workflow("旧名")
    r = ws.rename_workflow(wf["id"], "新名")
    assert r["name"] == "新名"
    assert ws.get_workflow(wf["id"])["name"] == "新名"


def test_delete_and_screenshot_cleanup(iso_root):
    wf = ws.create_workflow("待删")
    shot = iso_root / "data" / "workflows" / "screenshots" / wf["id"]
    shot.mkdir(parents=True)
    (shot / "a.png").write_bytes(b"x")

    ws.delete_workflow(wf["id"])
    assert not (iso_root / "data" / "workflows" / f"{wf['id']}.json").exists()
    assert not shot.exists()
    with pytest.raises(ws.WorkflowError) as e:
        ws.get_workflow(wf["id"])
    assert e.value.code == "WORKFLOW_NOT_FOUND"


# ---- 原子写 ----
def test_atomic_write_no_temp_left(iso_root):
    wf = ws.create_workflow("A")
    wf["name"] = "B"
    ws.save_workflow(wf)
    files = list((iso_root / "data" / "workflows").iterdir())
    assert [p.name for p in files if not p.name.endswith(".json")] == []


def test_autosave_allows_editing_intermediate(iso_root):
    """自动保存允许编辑中间态；严格保存仍然拦截。"""
    wf = ws.create_workflow("自动保存")
    wf["nodes"] = [n for n in wf["nodes"] if n["type"] != "end"]
    with pytest.raises(ws.WorkflowError) as e:
        ws.save_workflow(wf)
    assert e.value.code == "WORKFLOW_INVALID"

    saved = ws.save_workflow(wf, strict=False)
    assert [n["type"] for n in saved["nodes"]] == ["start"]
    assert ws.get_workflow(wf["id"])["nodes"] == saved["nodes"]


def test_save_preserves_created_at(iso_root):
    wf = ws.create_workflow("A")
    created = wf["created_at"]
    wf["name"] = "B"
    out = ws.save_workflow(wf)
    assert out["created_at"] == created
    assert out["updated_at"]
    assert ws.get_workflow(wf["id"])["name"] == "B"


def test_save_missing_workflow(iso_root):
    wf = ws.create_workflow("A")
    wf["id"] = "deadbeef" * 4  # 合法格式但文件不存在
    with pytest.raises(ws.WorkflowError) as e:
        ws.save_workflow(wf)
    assert e.value.code == "WORKFLOW_NOT_FOUND"


def test_save_rejects_invalid_graph(iso_root):
    wf = ws.create_workflow("A")
    wf["edges"] = [{"id": "loop", "source": wf["nodes"][0]["id"],
                    "target": wf["nodes"][0]["id"]}]  # 自环
    with pytest.raises(ws.WorkflowError) as e:
        ws.save_workflow(wf)
    assert e.value.code == "WORKFLOW_INVALID"


# ---- 乐观并发（revision）----
def test_save_rejects_stale_revision(iso_root):
    wf = ws.create_workflow("并发")
    assert wf["revision"] == 1
    saved = ws.save_workflow(wf, expected_revision=1)
    assert saved["revision"] == 2

    with pytest.raises(ws.WorkflowError) as e:
        ws.save_workflow(wf, expected_revision=1)
    assert e.value.code == "WORKFLOW_CONFLICT"
    # 冲突后不覆盖磁盘内容
    assert ws.get_workflow(wf["id"])["revision"] == 2

    again = ws.save_workflow(saved, expected_revision=2)
    assert again["revision"] == 3


def test_autosave_rejects_stale_revision(iso_root):
    wf = ws.create_workflow("自动保存并发")
    first = ws.save_workflow(wf, strict=False, expected_revision=1)
    assert first["revision"] == 2
    with pytest.raises(ws.WorkflowError) as e:
        ws.save_workflow(wf, strict=False, expected_revision=1)
    assert e.value.code == "WORKFLOW_CONFLICT"


def test_get_workflow_defaults_revision_for_old_file(iso_root):
    wf = ws.create_workflow("旧文件")
    path = iso_root / "data" / "workflows" / f"{wf['id']}.json"
    raw = json.loads(path.read_text(encoding="utf-8"))
    raw.pop("revision", None)
    path.write_text(json.dumps(raw, ensure_ascii=False), encoding="utf-8")
    assert ws.get_workflow(wf["id"])["revision"] == 1


# ---- 非法 id ----
@pytest.mark.parametrize("bad", ["../evil", "a/b", "", "x" * 65, "con*", "a b"])
def test_bad_id_rejected(iso_root, bad):
    with pytest.raises(ws.WorkflowError) as e:
        ws.get_workflow(bad)
    assert e.value.code == "WORKFLOW_BAD_ID"


def test_bad_id_rejected_on_delete_and_save(iso_root):
    with pytest.raises(ws.WorkflowError) as e1:
        ws.delete_workflow("../x")
    assert e1.value.code == "WORKFLOW_BAD_ID"
    with pytest.raises(ws.WorkflowError) as e2:
        ws.save_workflow({"id": "a/b"})
    assert e2.value.code == "WORKFLOW_BAD_ID"


# ---- 图校验 ----
def test_validate_missing_start(iso_root):
    errors = ws.validate_workflow(_wf([_node("a")], []))
    assert any("开始节点" in e for e in errors)


def test_validate_multiple_start_and_end_allowed(iso_root):
    """支持多入口 / 多出口：多个开始、结束节点不算错误。"""
    errors = ws.validate_workflow(_wf(
        [_node("s1", "start"), _node("s2", "start"),
         _node("e1", "end"), _node("e2", "end")], []))
    assert errors == []


def test_validate_duplicate_node_id(iso_root):
    errors = ws.validate_workflow(_wf([_node("s", "start"), _node("s")], []))
    assert any("重复" in e for e in errors)


def test_validate_dangling_edge(iso_root):
    errors = ws.validate_workflow(
        _wf([_node("s", "start")],
            [{"id": "e", "source": "s", "target": "ghost"}]))
    assert any("不存在" in e for e in errors)


def test_validate_cycle(iso_root):
    errors = ws.validate_workflow(_wf(
        [_node("s", "start"), _node("a"), _node("b")],
        [{"id": "e1", "source": "s", "target": "a"},
         {"id": "e2", "source": "a", "target": "b"},
         {"id": "e3", "source": "b", "target": "a"}]))
    assert any("环" in e for e in errors)


def test_validate_valid_graph_without_edges(iso_root):
    assert ws.validate_workflow(_wf([_node("s", "start"), _node("e")], [])) == []


# ---- 变量引用校验 ----
def _ref_wf(value, node_type="end", extra=None) -> dict:
    """start → 目标节点 → end 的最小可运行图，用于引用校验。"""
    data = {"return_mode": "text", "return_text": value} if node_type == "end" else dict(extra or {})
    if node_type != "end":
        data["_ref_value"] = value
    target = _node("n1", node_type, **data)
    return _wf(
        [_node("s", "start"), target, _node("e", "end")],
        [{"id": "e1", "source": "s", "target": "n1"},
         {"id": "e2", "source": "n1", "target": "e"}],
    )


def test_validate_ref_missing_node(iso_root):
    wf = _ref_wf("${ghost.value}")
    errors = ws.validate_workflow(wf)
    assert any("目标节点不存在" in e and "ghost" in e for e in errors)
    # 保存/自动保存允许中间态，不因删除节点后残留引用而阻断
    assert ws.validate_workflow(wf, check_tools=False) == []


def test_validate_ref_missing_node_in_end_items(iso_root):
    """截图场景：结束节点 return_items 中引用已删除节点的输出。"""
    wf = _wf(
        [_node("s", "start"),
         _node("e", "end", return_mode="vars", return_items=[
             {"name": "Group1", "type": "string", "value": "${ghost.Group1}"},
             {"name": "Group2", "type": "string", "value": "${ghost.Group2}"},
         ])],
        [{"id": "e1", "source": "s", "target": "e"}],
    )
    errors = ws.validate_workflow(wf)
    assert any("目标节点不存在" in e and "ghost" in e for e in errors)
    assert sum("Group" in e for e in errors) == 2


def test_validate_ref_existing_node_ok(iso_root):
    assert ws.validate_workflow(_ref_wf("${s.value}")) == []


def test_validate_ref_escaped_literal_ignored(iso_root):
    assert ws.validate_workflow(_ref_wf("$${ghost.value}")) == []


def test_validate_ref_code_nodes_are_lenient(iso_root):
    """code / browser_js 运行时 strict=False，未知 ${...} 不应阻断。"""
    wf = _ref_wf("", node_type="code", extra={"code": "const s = `${ghost.value}`;"})
    assert ws.validate_workflow(wf) == []


def test_validate_ref_nested_object_scanned(iso_root):
    wf = _ref_wf("", node_type="http",
                 extra={"url": "http://127.0.0.1/", "body": {"q": "${ghost.value}"}})
    assert any("目标节点不存在" in e and "ghost" in e for e in ws.validate_workflow(wf))


def test_validate_ref_scope_variables(iso_root):
    gvs.save_variables([{"name": "api", "type": "string", "value": "x"}])
    wf = _wf(
        [_node("s", "start", variables=[{"name": "city", "type": "string", "value": "x"}]),
         _node("e", "end", return_mode="text",
               return_text="${local.city}/${global.api}")],
        [{"id": "e1", "source": "s", "target": "e"}],
    )
    wf["variables"] = [{"name": "city", "type": "string", "value": "x"}]
    assert ws.validate_workflow(wf) == []

    bad = dict(wf, nodes=[
        _node("s", "start", variables=[]),
        _node("e", "end", return_mode="text",
              return_text="${local.missing}/${global.missing}"),
    ])
    bad["variables"] = []
    errors = ws.validate_workflow(bad)
    assert any("local.missing" in e for e in errors)
    assert any("global.missing" in e for e in errors)


# ---- 工具引用 ----
def test_validate_tool_exists(iso_root):
    assert ws.validate_workflow(_tool_wf("红队", "nmap")) == []
    # 工具存在于另一个导航下也应命中（跨导航查找）
    assert ws.validate_workflow(_tool_wf("红队", "scan")) == []


def test_validate_tool_missing_flag(iso_root):
    wf = _tool_wf("红队", "ghost-tool")
    assert any("引用的工具不存在" in e for e in ws.validate_workflow(wf, check_tools=True))
    # 跳过工具存在性时仅要求 data.menu/data.name 齐全
    assert ws.validate_workflow(wf, check_tools=False) == []


def test_validate_tool_node_missing_data(iso_root):
    wf = _wf([_node("s", "start"), _node("t", "tool"), _node("e", "end")],
             [{"id": "e1", "source": "s", "target": "t"},
              {"id": "e2", "source": "t", "target": "e"}])
    assert any("缺少 data.menu/data.name" in e
               for e in ws.validate_workflow(wf, check_tools=False))


# ---- 执行引擎 ----
def _persist(nodes: list, edges: list, variables=None) -> dict:
    """创建并保存一个真实工作流文件（执行引擎按 id 读取）。

    画布要求固定一个结束节点：测试未提供时自动补一个并接到链尾。
    """
    wf = ws.create_workflow("执行测试")
    if not any(isinstance(n, dict) and n.get("type") == "end" for n in nodes):
        end_id = "autoend"
        nodes = [*nodes, _node(end_id, "end")]
        tail = edges[-1]["target"] if edges else nodes[0]["id"]
        edges = [*edges, {"id": "autoend-edge", "source": tail, "target": end_id}]
    wf["nodes"] = nodes
    wf["edges"] = edges
    if variables is not None:
        wf["variables"] = variables
    return ws.save_workflow(wf)


def _chain(*ids: str) -> list:
    return [{"id": f"e{i}", "source": s, "target": t}
            for i, (s, t) in enumerate(zip(ids, ids[1:]))]


def _wait_run(run_id: str, timeout: float = 10.0) -> dict:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        run = ws.get_run_status(run_id)
        if run and run["status"] in ("success", "failed", "cancelled"):
            return run
        time.sleep(0.02)
    raise AssertionError(f"运行未在 {timeout}s 内结束：{ws.get_run_status(run_id)}")


def _py(code: str) -> str:
    return subprocess.list2cmdline([sys.executable, "-c", code])


def test_run_sequential_and_events(iso_root):
    wf = _persist(
        [_node("s", "start"), _node("d", "delay", seconds=0.01), _node("e", "end")],
        _chain("s", "d", "e"))
    events = []
    run_id = ws.run_workflow(wf["id"], emit=lambda ev, p: events.append((ev, p)))

    assert isinstance(run_id, str) and len(run_id) == 32
    run = _wait_run(run_id)
    assert run["status"] == "success"
    assert [run["nodes"][n]["status"] for n in ("s", "d", "e")] == ["success"] * 3
    assert run["variables"]["s"] == {} and run["variables"]["e"] == {}

    names = [e[0] for e in events]
    assert names[0] == "workflow.run.started"
    assert names[-1] == "workflow.run.finished"
    # 每个节点两条：running + success
    assert names.count("workflow.node.updated") == 6
    assert events[0][1]["total"] == 3
    assert events[0][1]["status"] == "running"
    assert events[-1][1]["status"] == "success"
    for _ev, payload in events:
        json.dumps(payload)  # 事件 payload 必须 JSON 可序列化


def test_run_skips_orphan_nodes(iso_root):
    """未与开始节点连线的孤立节点不执行，标记为跳过。"""
    wf = _persist(
        [_node("s", "start"), _node("d", "delay", seconds=0.01), _node("e", "end"),
         _node("orphan", "delay", seconds=0.01)],
        _chain("s", "d", "e"))
    run = _wait_run(ws.run_workflow(wf["id"]))

    assert run["status"] == "success"
    assert run["nodes"]["d"]["status"] == "success"
    assert run["nodes"]["orphan"]["status"] == "skipped"
    assert "未连接到开始节点" in run["nodes"]["orphan"]["logs"][-1]


def test_run_multiple_starts_keep_all_reachable(iso_root):
    """多个开始节点时，只跳过不属于任何开始节点可达集合的节点。"""
    wf = _persist(
        [_node("s1", "start"), _node("s2", "start"),
         _node("d1", "delay", seconds=0.01), _node("d2", "delay", seconds=0.01),
         _node("e", "end"), _node("orphan", "delay", seconds=0.01)],
        [{"id": "e1", "source": "s1", "target": "d1"},
         {"id": "e2", "source": "s2", "target": "d2"},
         {"id": "e3", "source": "d1", "target": "e"},
         {"id": "e4", "source": "d2", "target": "e"}])
    run = _wait_run(ws.run_workflow(wf["id"]))

    assert run["status"] == "success"
    for nid in ("s1", "s2", "d1", "d2", "e"):
        assert run["nodes"][nid]["status"] == "success"
    assert run["nodes"]["orphan"]["status"] == "skipped"


def test_run_failure_marks_following_skipped(iso_root):
    wf = _persist(
        [_node("s", "start"), _node("c", "command", command="exit 1"), _node("e", "end")],
        _chain("s", "c", "e"))
    run = _wait_run(ws.run_workflow(wf["id"]))
    assert run["status"] == "failed"
    assert run["nodes"]["c"]["status"] == "failed"
    assert run["nodes"]["c"]["error"]["code"] == "NODE_COMMAND_FAILED"
    # 失败节点也保留结构化输出（stdout/stderr/exit_code）
    assert run["nodes"]["c"]["output"]["exit_code"] == 1
    assert "stdout" in run["nodes"]["c"]["output"]
    assert run["nodes"]["e"]["status"] == "skipped"


def test_run_cancel_delay(iso_root):
    wf = _persist(
        [_node("s", "start"), _node("d", "delay", seconds=30), _node("e", "end")],
        _chain("s", "d", "e"))
    t0 = time.monotonic()
    run_id = ws.run_workflow(wf["id"])
    assert time.monotonic() - t0 < 1.0  # 立即返回，不在 RPC 内执行长任务
    assert ws.cancel_run(run_id) == {"ok": True}
    run = _wait_run(run_id)
    assert run["status"] == "cancelled"
    assert run["nodes"]["d"]["status"] in ("cancelled", "skipped")
    assert run["nodes"]["e"]["status"] == "skipped"


def test_interpolate_success_and_nested():
    assert ws._interpolate("q=${n.stdout}", {"n": {"stdout": "hi"}}) == "q=hi"
    assert ws._interpolate({"u": "${n.data.x}"},
                           {"n": {"data": {"x": 1}}}) == {"u": "1"}
    assert ws._interpolate(["${n.arr.0}"],
                           {"n": {"arr": ["a"]}}) == ["a"]


def test_interpolate_missing():
    with pytest.raises(ws.WorkflowError) as e1:
        ws._interpolate("${ghost.x}", {})
    assert e1.value.code == "VAR_NOT_FOUND"
    with pytest.raises(ws.WorkflowError) as e2:
        ws._interpolate("${n.nope}", {"n": {"stdout": "x"}})
    assert e2.value.code == "VAR_NOT_FOUND"


def test_run_missing_variable_rejected_before_start(iso_root):
    """引用已删除节点：运行前校验直接拦截，不再启动后 3ms 才失败。"""
    wf = _persist(
        [_node("s", "start"), _node("d", "delay", seconds="${ghost.seconds}")],
        _chain("s", "d"))
    with pytest.raises(ws.WorkflowError) as ei:
        ws.run_workflow(wf["id"])
    assert ei.value.code == "WORKFLOW_INVALID"
    assert "ghost" in ei.value.message


def test_run_interpolation_from_command_output(iso_root):
    wf = _persist(
        [_node("s", "start"),
         _node("c", "command", command=_py("print(0.01)")),
         _node("d", "delay", seconds="${c.stdout}"),
         _node("e", "end")],
        _chain("s", "c", "d", "e"))
    run = _wait_run(ws.run_workflow(wf["id"]))
    assert run["status"] == "success"
    assert "0.01" in run["nodes"]["c"]["output"]["stdout"]


def test_command_output_capture(iso_root):
    code = "import sys;print('out-line');print('err-line', file=sys.stderr)"
    wf = _persist(
        [_node("s", "start"), _node("c", "command", command=_py(code))],
        _chain("s", "c"))
    run = _wait_run(ws.run_workflow(wf["id"]))
    out = run["nodes"]["c"]["output"]
    assert run["status"] == "success"
    assert "out-line" in out["stdout"]
    assert "err-line" in out["stderr"]
    assert out["exit_code"] == 0


def test_command_timeout(iso_root):
    wf = _persist(
        [_node("s", "start"),
         _node("c", "command", command=_py("import time;time.sleep(5)"), timeout=0.3)],
        _chain("s", "c"))
    run = _wait_run(ws.run_workflow(wf["id"]))
    assert run["status"] == "failed"
    assert run["nodes"]["c"]["error"]["code"] == "NODE_COMMAND_FAILED"
    assert "超时" in run["nodes"]["c"]["error"]["message"]
    # 超时也保留已捕获的部分输出（三字段）
    assert set(run["nodes"]["c"]["output"]) == {"stdout", "stderr", "exit_code"}


def test_command_failure_keeps_structured_output(iso_root):
    """命令退出码非 0：节点仍标记失败、下游跳过，但完整 stdout/stderr/exit_code 落进 output。"""
    code = "import sys;print('before');print('boom', file=sys.stderr);sys.exit(3)"
    wf = _persist(
        [_node("s", "start"), _node("c", "command", command=_py(code)), _node("e", "end")],
        _chain("s", "c", "e"))
    run = _wait_run(ws.run_workflow(wf["id"]))
    assert run["status"] == "failed"
    node = run["nodes"]["c"]
    assert node["status"] == "failed"
    assert node["error"]["code"] == "NODE_COMMAND_FAILED"
    assert "退出码 3" in node["error"]["message"]
    out = node["output"]
    assert out is not None
    assert "before" in out["stdout"]
    assert "boom" in out["stderr"]
    assert out["exit_code"] == 3
    assert run["nodes"]["e"]["status"] == "skipped"


def _http_response(status=200, body=b"hello", headers=None):
    class _Resp:
        def __init__(self):
            self.status = status
            self.headers = headers or {"Content-Type": "text/plain; charset=utf-8"}

        def read(self):
            return body

        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

    return _Resp()


def test_http_node_stubbed(iso_root, monkeypatch):
    monkeypatch.setattr(ws.urllib.request, "urlopen",
                        lambda req, timeout=None: _http_response())
    wf = _persist(
        [_node("s", "start"),
         _node("h", "http", url="http://unit.local/x", method="GET")],
        _chain("s", "h"))
    run = _wait_run(ws.run_workflow(wf["id"]))
    out = run["nodes"]["h"]["output"]
    assert run["status"] == "success"
    assert out["status"] == 200
    assert out["body"] == "hello"
    assert isinstance(out["headers"], dict)


def test_http_node_headers_json_string(iso_root, monkeypatch):
    captured = {}

    def _open(req, timeout=None):
        captured["headers"] = dict(req.header_items())
        return _http_response()

    monkeypatch.setattr(ws.urllib.request, "urlopen", _open)
    wf = _persist(
        [_node("s", "start"),
         _node("h", "http", url="http://unit.local/x",
               headers='{"X-Token": "abc", "Accept": "application/json"}')],
        _chain("s", "h"))
    run = _wait_run(ws.run_workflow(wf["id"]))
    assert run["status"] == "success"
    assert captured["headers"].get("X-token") == "abc"
    assert captured["headers"].get("Accept") == "application/json"


def test_http_node_headers_invalid_json_fails(iso_root, monkeypatch):
    monkeypatch.setattr(ws.urllib.request, "urlopen",
                        lambda req, timeout=None: _http_response())
    wf = _persist(
        [_node("s", "start"),
         _node("h", "http", url="http://unit.local/x", headers="{bad json")],
        _chain("s", "h"))
    run = _wait_run(ws.run_workflow(wf["id"]))
    assert run["status"] == "failed"
    assert run["nodes"]["h"]["error"]["code"] == "NODE_HTTP_FAILED"
    assert "JSON" in run["nodes"]["h"]["error"]["message"]


def test_http_error_returns_body(iso_root, monkeypatch):
    def _raise_404(req, timeout=None):
        raise urllib.error.HTTPError(
            "http://unit.local/x", 404, "Not Found",
            {"Content-Type": "text/plain"}, io.BytesIO(b"nope"))

    monkeypatch.setattr(ws.urllib.request, "urlopen", _raise_404)
    wf = _persist(
        [_node("s", "start"), _node("h", "http", url="http://unit.local/missing")],
        _chain("s", "h"))
    run = _wait_run(ws.run_workflow(wf["id"]))
    out = run["nodes"]["h"]["output"]
    assert run["status"] == "success"
    assert out["status"] == 404
    assert out["body"] == "nope"


def test_http_network_error_fails(iso_root, monkeypatch):
    def _raise(req, timeout=None):
        raise urllib.error.URLError("boom")

    monkeypatch.setattr(ws.urllib.request, "urlopen", _raise)
    wf = _persist(
        [_node("s", "start"), _node("h", "http", url="http://unit.local/x")],
        _chain("s", "h"))
    run = _wait_run(ws.run_workflow(wf["id"]))
    assert run["status"] == "failed"
    assert run["nodes"]["h"]["error"]["code"] == "NODE_HTTP_FAILED"


def test_tool_node_stubbed(iso_root, monkeypatch):
    monkeypatch.setattr(ws.execute_service, "run_tool",
                        lambda menu, name: {"ok": True, "message": "已启动",
                                            "run_type": "直接打开"})
    base = _tool_wf("红队", "nmap")
    wf = _persist(base["nodes"], base["edges"])
    run = _wait_run(ws.run_workflow(wf["id"]))
    out = run["nodes"]["t"]["output"]
    assert run["status"] == "success"
    assert out == {"ok": True, "message": "已启动", "run_type": "直接打开"}


def test_run_rejects_invalid_tool_ref(iso_root):
    base = _tool_wf("红队", "ghost-tool")
    wf = _persist(base["nodes"], base["edges"])
    with pytest.raises(ws.WorkflowError) as e:
        ws.run_workflow(wf["id"])
    assert e.value.code == "WORKFLOW_INVALID"
    assert "ghost-tool" in e.value.message


def test_run_status_and_list(iso_root):
    assert ws.get_run_status("nope") is None
    with pytest.raises(ws.WorkflowError) as e:
        ws.cancel_run("nope")
    assert e.value.code == "RUN_NOT_FOUND"

    wf = _persist([_node("s", "start"), _node("e", "end")], _chain("s", "e"))
    run_id = ws.run_workflow(wf["id"])
    _wait_run(run_id)

    status = ws.get_run_status(run_id)
    assert status["run_id"] == run_id
    status["status"] = "hacked"
    assert ws.get_run_status(run_id)["status"] == "success"  # 深拷贝隔离

    runs = ws.list_runs(wf["id"])
    assert runs and runs[0]["run_id"] == run_id
    assert runs[0]["status"] == "success"
    assert {r["run_id"] for r in ws.list_runs()} >= {run_id}
    assert ws.list_runs("other-workflow-id") == []


def test_list_running_workflows_reflects_registry(iso_root):
    """list_running_workflows 只列出 _runs 中 status==running 的 workflow_id。"""
    saved = dict(ws._runs)
    try:
        ws._runs.clear()
        ws._runs["r1"] = {"run_id": "r1", "workflow_id": "wfA", "status": "running",
                           "started_at": "2024-01-01T00:00:00"}
        ws._runs["r2"] = {"run_id": "r2", "workflow_id": "wfB", "status": "success",
                           "started_at": "2024-01-01T00:00:00"}
        # 嵌套调用：顶层 wfA 调 wfC，子 run 以 '::call::' 前缀登记，随顶层一起在列
        ws._runs["r3"] = {"run_id": "r3", "workflow_id": "wfA::call:wfC", "status": "running",
                           "started_at": "2024-01-01T00:00:00"}
        running = ws.list_running_workflows()
        assert "wfA" in running
        assert "wfA::call:wfC" in running
        assert "wfB" not in running  # 已结束的不在列
        # 排序稳定
        assert running == sorted(running)
    finally:
        ws._runs.clear()
        ws._runs.update(saved)


def test_archive_node_artifacts(iso_root):
    """节点输出中的本地文件复制到 data/runs/<工作流>/<运行>/<节点>/。"""
    src = iso_root / "data" / "workflow-assets" / "a.png"
    src.parent.mkdir(parents=True)
    src.write_bytes(b"png")
    entries = ws._archive_node_artifacts(
        {"workflow_id": "wf1", "run_id": "run1"}, {"id": "n1"},
        {"path": str(src), "images": [{"path": str(src)}]},
    )
    assert len(entries) == 1  # 同一文件只归档一次
    archived = Path(entries[0]["path"])
    assert archived.read_bytes() == b"png"
    assert archived.parent == iso_root / "data" / "runs" / "wf1" / "run1" / "n1"
    assert ws._archive_node_artifacts(
        {"workflow_id": "wf1::loop", "run_id": "run1"}, {"id": "n1"},
        {"path": str(src)}) == []


def test_node_debug_reruns_with_recorded_input(iso_root):
    wf = _persist(
        [_node("s", "start"), _node("a", "aggregate", items=[{"name": "y", "value": "hi"}]),
         _node("e", "end")],
        _chain("s", "a", "e"))
    run_id = ws.run_workflow(wf["id"])
    run = _wait_run(run_id)

    assert "_debug_input" not in run["nodes"]["a"]  # 未脱敏输入不进入快照
    result = ws.debug_node(run_id, "a")
    assert result["status"] == "success"
    assert result["output"] == {"y": "hi"}
    assert result["duration_ms"] >= 0
    # 原运行结果不受影响
    assert ws.get_run_status(run_id)["nodes"]["a"]["output"] == {"y": "hi"}

    with pytest.raises(ws.WorkflowError) as e:
        ws.debug_node(run_id, "missing")
    assert e.value.code == "RUN_NODE_NOT_FOUND"


def test_node_debug_rejects_unexecuted_node(iso_root):
    wf = _persist(
        [_node("s", "start"), _node("e", "end"), _node("o", "delay", seconds=0.01)],
        _chain("s", "e"))
    run_id = ws.run_workflow(wf["id"])
    _wait_run(run_id)
    with pytest.raises(ws.WorkflowError) as e:
        ws.debug_node(run_id, "o")
    assert e.value.code == "RUN_NODE_NO_INPUT"


# ---- 浏览器节点（自动化层全部打桩，不创建 WebView2）----
@pytest.fixture
def win32(monkeypatch):
    monkeypatch.setattr(sys, "platform", "win32")


def _browser_wf(ntype: str, **data) -> dict:
    return _persist(
        [_node("s", "start"), _node("b", ntype, **data), _node("e", "end")],
        _chain("s", "b", "e"))


def _run_browser_node(wf: dict) -> tuple:
    run_id = ws.run_workflow(wf["id"])
    return run_id, _wait_run(run_id)


def test_browser_open_writes_variables(iso_root, monkeypatch, win32):
    calls = {}

    def _ensure(tab_id, url="about:blank"):
        calls["ensure"] = (tab_id, url)
        return {"tab_id": tab_id}

    def _navigate(tab_id, url, timeout=30, cancel_event=None):
        calls["navigate"] = (tab_id, url, timeout)
        return {"url": "https://final.example/", "title": "最终标题"}

    monkeypatch.setattr(ws.browser_automation, "ensure_session", _ensure)
    monkeypatch.setattr(ws.browser_automation, "navigate", _navigate)

    wf = _browser_wf("browser_open", url="https://start.example/", timeout=7)
    _run_id, run = _run_browser_node(wf)

    assert run["status"] == "success"
    assert run["variables"]["b"] == {"url": "https://final.example/", "title": "最终标题"}
    tab = f"wf::{wf['id']}"
    assert calls["ensure"] == (tab, "https://start.example/")
    assert calls["navigate"] == (tab, "https://start.example/", 7.0)
    json.dumps(run)


def test_browser_wait_writes_output_and_passes_flags(iso_root, monkeypatch, win32):
    calls = {}

    def _wait(tab_id, selector, timeout=30, visible=True, cancel_event=None):
        calls.update(tab_id=tab_id, selector=selector, timeout=timeout, visible=visible)
        return {"found": True, "visible": visible}

    monkeypatch.setattr(ws.browser_automation, "wait_element", _wait)
    wf = _browser_wf("browser_wait", selector="#main", visible=False, timeout=2)
    _run_id, run = _run_browser_node(wf)

    assert run["status"] == "success"
    assert run["variables"]["b"] == {"found": True, "selector": "#main"}
    assert calls == {
        "tab_id": f"wf::{wf['id']}", "selector": "#main",
        "timeout": 2.0, "visible": False,
    }


def test_browser_click_writes_ok(iso_root, monkeypatch, win32):
    calls = {}

    def _click(tab_id, selector, use_cdp=False, timeout=30, cancel_event=None):
        calls.update(selector=selector, use_cdp=use_cdp, timeout=timeout)
        return {"clicked": True, "mode": "cdp"}

    monkeypatch.setattr(ws.browser_automation, "click", _click)
    wf = _browser_wf("browser_click", selector="button.go", use_cdp=True, timeout=5)
    _run_id, run = _run_browser_node(wf)

    assert run["status"] == "success"
    assert run["variables"]["b"] == {"ok": True}
    assert calls == {"selector": "button.go", "use_cdp": True, "timeout": 5.0}


def test_browser_input_writes_ok(iso_root, monkeypatch, win32):
    calls = {}

    def _type(tab_id, selector, text, timeout=30, cancel_event=None):
        calls.update(selector=selector, text=text, timeout=timeout)
        return {"typed": True, "mode": "cdp", "length": len(text)}

    monkeypatch.setattr(ws.browser_automation, "type_text", _type)
    wf = _browser_wf("browser_input", selector="input[name=q]", text="你好", timeout=4)
    _run_id, run = _run_browser_node(wf)

    assert run["status"] == "success"
    assert run["variables"]["b"] == {"ok": True}
    assert calls == {"selector": "input[name=q]", "text": "你好", "timeout": 4.0}


def test_browser_extract_attr_writes_value(iso_root, monkeypatch, win32):
    calls = {}

    def _extract(tab_id, selector, mode="text", attr="", timeout=30):
        calls.update(selector=selector, mode=mode, attr=attr, timeout=timeout)
        return {"value": "https://link.example/"}

    monkeypatch.setattr(ws.browser_automation, "extract", _extract)
    wf = _browser_wf("browser_extract", selector="a.next", mode="attr", attr="href")
    _run_id, run = _run_browser_node(wf)

    assert run["status"] == "success"
    assert run["variables"]["b"] == {"value": "https://link.example/"}
    assert calls == {
        "selector": "a.next", "mode": "attr",
        "attr": "href", "timeout": 30.0,
    }


def test_browser_js_writes_result(iso_root, monkeypatch, win32):
    calls = {}

    def _eval(tab_id, script, timeout=30):
        calls.update(script=script, timeout=timeout)
        return {"count": 2, "items": [1, 2]}

    monkeypatch.setattr(ws.browser_automation, "eval_js", _eval)
    wf = _browser_wf("browser_js", script="({count: 2, items: [1, 2]})")
    _run_id, run = _run_browser_node(wf)

    assert run["status"] == "success"
    assert run["variables"]["b"] == {"result": {"count": 2, "items": [1, 2]}}
    assert calls["timeout"] == 30.0


def test_browser_screenshot_path_and_directory(iso_root, monkeypatch, win32):
    calls = {}

    def _shot(tab_id, path, timeout=30, full_page=True):
        calls.update(path=path, timeout=timeout, full_page=full_page)
        Path(path).write_bytes(b"\x89PNG")
        return {"path": path}

    monkeypatch.setattr(ws.browser_automation, "screenshot", _shot)
    wf = _browser_wf("browser_screenshot", timeout=9)
    run_id, run = _run_browser_node(wf)

    rel = f"data/workflows/screenshots/{wf['id']}/{run_id}/b.png"
    expected = iso_root / rel
    assert run["status"] == "success"
    out = run["variables"]["b"]
    assert out["path"] == str(expected)
    assert out["relative_path"] == rel.replace("\\", "/")
    assert out["filename"] == "b.png"
    assert calls == {"path": str(expected), "timeout": 9.0, "full_page": False}
    assert expected.read_bytes() == b"\x89PNG"
    assert run["nodes"]["b"]["output"]["path"] == str(expected)
    assert run["nodes"]["b"]["output"]["relative_path"] == rel.replace("\\", "/")

    # 截图落在 workflow_id 目录下，delete_workflow 的历史清理可命中
    wf_dir = iso_root / "data" / "workflows" / "screenshots" / wf["id"]
    assert wf_dir.is_dir()
    ws.delete_workflow(wf["id"])
    assert not wf_dir.exists()


def test_browser_screenshot_full_page_flag(iso_root, monkeypatch, win32):
    calls = {}

    def _shot(tab_id, path, timeout=30, full_page=True):
        calls["full_page"] = full_page
        Path(path).write_bytes(b"\x89PNG")
        return {"path": path}

    monkeypatch.setattr(ws.browser_automation, "screenshot", _shot)
    wf = _browser_wf("browser_screenshot", full_page=True)
    _run_id, run = _run_browser_node(wf)

    assert run["status"] == "success"
    assert calls["full_page"] is True


@pytest.mark.parametrize("ntype,data,needle", [
    ("browser_open", {}, "URL"),
    ("browser_wait", {}, "选择器"),
    ("browser_click", {}, "选择器"),
    ("browser_input", {}, "选择器"),
    ("browser_js", {}, "脚本"),
])
def test_browser_node_requires_parameters(iso_root, win32, ntype, data, needle):
    wf = _browser_wf(ntype, **data)
    with pytest.raises(ws.WorkflowError) as exc:
        ws.run_workflow(wf["id"])
    assert exc.value.code == "WORKFLOW_INVALID"
    assert needle in exc.value.message


def test_browser_extract_rejects_bad_mode_and_missing_attr(iso_root, win32):
    wf = _browser_wf("browser_extract", selector="#x", mode="xml")
    _run_id, run = _run_browser_node(wf)
    assert run["nodes"]["b"]["error"]["code"] == "NODE_BROWSER_FAILED"
    assert "xml" in run["nodes"]["b"]["error"]["message"]

    wf2 = _browser_wf("browser_extract", selector="#x", mode="attr")
    _run_id2, run2 = _run_browser_node(wf2)
    assert run2["nodes"]["b"]["error"]["code"] == "NODE_BROWSER_FAILED"
    assert "attr" in run2["nodes"]["b"]["error"]["message"]


def test_browser_automation_error_maps_code_and_context(iso_root, monkeypatch, win32):
    def _wait(*_a, **_kw):
        raise ws.browser_automation.BrowserAutomationError(
            "ELEMENT_TIMEOUT", "等待元素超时")

    monkeypatch.setattr(ws.browser_automation, "wait_element", _wait)
    wf = _browser_wf("browser_wait", selector="#ghost")
    _run_id, run = _run_browser_node(wf)

    err = run["nodes"]["b"]["error"]
    assert run["status"] == "failed"
    assert err["code"] == "ELEMENT_TIMEOUT"
    assert "selector=#ghost" in err["message"]
    assert f"wf::{wf['id']}" in err["message"]


def test_browser_nodes_require_windows(iso_root, monkeypatch):
    monkeypatch.setattr(sys, "platform", "linux")
    wf = _browser_wf("browser_open", url="https://example.com/")
    _run_id, run = _run_browser_node(wf)

    assert run["status"] == "failed"
    err = run["nodes"]["b"]["error"]
    assert err["code"] == "BROWSER_UNSUPPORTED"
    assert "Windows" in err["message"]


def test_delete_workflow_releases_browser_session(iso_root, monkeypatch, win32):
    from bridge import native_browser

    calls = []
    monkeypatch.setattr(native_browser, "release_session",
                        lambda tab_id: calls.append(tab_id) or {"ok": True})
    wf = ws.create_workflow("待删")
    assert ws.delete_workflow(wf["id"]) == {"deleted": wf["id"]}
    assert calls == [f"wf::{wf['id']}"]


def test_delete_workflow_ignores_release_failure(iso_root, monkeypatch, win32):
    from bridge import native_browser

    def _boom(_tab_id):
        raise RuntimeError("release boom")

    monkeypatch.setattr(native_browser, "release_session", _boom)
    wf = ws.create_workflow("待删")
    assert ws.delete_workflow(wf["id"]) == {"deleted": wf["id"]}
    assert not (iso_root / "data" / "workflows" / f"{wf['id']}.json").exists()


# ---- 业务逻辑系统节点 ----
def _code_wf(code: str, wid: str = "code1") -> dict:
    return _wf([_node("s", "start"), _node("c", "code", code=code),
                _node("e", "end")], _chain("s", "c", "e"), wid=wid)


def test_code_node_output(iso_root):
    base = _code_wf("print('code-ok')")
    wf = _persist(base["nodes"], base["edges"])
    run = _wait_run(ws.run_workflow(wf["id"]))
    out = run["nodes"]["c"]["output"]
    assert run["status"] == "success"
    assert "code-ok" in out["stdout"] and out["exit_code"] == 0


def test_code_node_main_returns_json(iso_root):
    """主函数约定：params 注入 + main() 返回值展开为节点输出（嵌套对象/数组保留）。"""
    code = (
        "async function main() {\n"
        "  return { key0: params.input + params.input, key1: ['a', 'b'], key2: { key21: 'hi' } };\n"
        "}\n"
    )
    wf = _persist(
        [_node("s", "start"), _node("c", "code", code=code, language="javascript",
                                    input_vars=[{"name": "input", "type": "string", "value": "ab"}]),
         _node("e", "end")],
        _chain("s", "c", "e"),
    )
    run = _wait_run(ws.run_workflow(wf["id"]))
    assert run["status"] == "success"
    out = run["nodes"]["c"]["output"]
    assert out["key0"] == "abab"
    assert out["key1"] == ["a", "b"]
    assert out["key2"] == {"key21": "hi"}


def test_if_branch_skips_other_branch(iso_root):
    nodes = [
        _node("s", "start", variables=[{"name": "n", "value": 5, "type": "number"}]),
        _node("f", "if", left="${s.n}", operator=">", right="2"),
        _node("yes", "delay", seconds=0.01),
        _node("no", "delay", seconds=0.01),
        _node("e", "end"),
    ]
    edges = [
        {"id": "e0", "source": "s", "target": "f"},
        {"id": "e1", "source": "f", "target": "yes", "sourceHandle": "true"},
        {"id": "e2", "source": "f", "target": "no", "sourceHandle": "false"},
        {"id": "e3", "source": "yes", "target": "e"},
        {"id": "e4", "source": "no", "target": "e"},
    ]
    wf = _persist(nodes, edges)
    run = _wait_run(ws.run_workflow(wf["id"]))
    assert run["status"] == "success"
    assert run["nodes"]["f"]["output"]["branch"] == "true"
    assert run["nodes"]["yes"]["status"] == "success"
    assert run["nodes"]["no"]["status"] == "skipped"


def test_error_branch_recover_on_failure(iso_root):
    """命令失败 → 异常分支命中 error 出口、兜底链路执行，整体报成功（已恢复）。"""
    nodes = [
        _node("s", "start"),
        _node("c", "command", command="exit 1"),
        _node("g", "error"),
        _node("ok", "delay", seconds=0.01),
        _node("fix", "delay", seconds=0.01),
        _node("e", "end"),
    ]
    edges = [
        {"id": "e0", "source": "s", "target": "c"},
        {"id": "e1", "source": "c", "target": "g"},
        {"id": "e2", "source": "g", "target": "ok", "sourceHandle": "ok"},
        {"id": "e3", "source": "g", "target": "fix", "sourceHandle": "error"},
        {"id": "e4", "source": "ok", "target": "e"},
        {"id": "e5", "source": "fix", "target": "e"},
    ]
    wf = _persist(nodes, edges)
    run = _wait_run(ws.run_workflow(wf["id"]))
    assert run["status"] == "success"
    assert run["recovered"] is True
    assert run["nodes"]["c"]["status"] == "failed"
    assert run["nodes"]["g"]["output"]["branch"] == "error"
    assert run["nodes"]["g"]["output"]["failed_node"] == "c"
    assert run["nodes"]["ok"]["status"] == "skipped"     # 正常出口未命中
    assert run["nodes"]["fix"]["status"] == "success"     # 异常出口跑通
    assert run["nodes"]["e"]["status"] == "success"


def test_error_branch_ok_when_upstream_success(iso_root):
    """上游成功 → 异常分支走 ok 出口，异常出口跳过，非恢复。"""
    nodes = [
        _node("s", "start"),
        _node("c", "command", command="exit 0"),
        _node("g", "error"),
        _node("ok", "delay", seconds=0.01),
        _node("fix", "delay", seconds=0.01),
        _node("e", "end"),
    ]
    edges = [
        {"id": "e0", "source": "s", "target": "c"},
        {"id": "e1", "source": "c", "target": "g"},
        {"id": "e2", "source": "g", "target": "ok", "sourceHandle": "ok"},
        {"id": "e3", "source": "g", "target": "fix", "sourceHandle": "error"},
        {"id": "e4", "source": "ok", "target": "e"},
        {"id": "e5", "source": "fix", "target": "e"},
    ]
    wf = _persist(nodes, edges)
    run = _wait_run(ws.run_workflow(wf["id"]))
    assert run["status"] == "success"
    assert run["recovered"] is False
    assert run["nodes"]["c"]["status"] == "success"
    assert run["nodes"]["g"]["output"]["branch"] == "ok"
    assert run["nodes"]["ok"]["status"] == "success"
    assert run["nodes"]["fix"]["status"] == "skipped"
    assert run["nodes"]["e"]["status"] == "success"


def test_fail_fast_without_error_node(iso_root):
    """不含异常分支节点时保持 fail-fast：命令失败 → 后续全跳过、报失败。"""
    nodes = [
        _node("s", "start"),
        _node("c", "command", command="exit 1"),
        _node("d", "delay", seconds=0.01),
        _node("e", "end"),
    ]
    wf = _persist(nodes, _chain("s", "c", "d", "e"))
    run = _wait_run(ws.run_workflow(wf["id"]))
    assert run["status"] == "failed"
    assert run["recovered"] is False
    assert run["nodes"]["c"]["status"] == "failed"
    assert run["nodes"]["d"]["status"] == "skipped"
    assert run["nodes"]["e"]["status"] == "skipped"


def test_loop_batch_and_aggregate(iso_root):
    loop_body = {"nodes": [_node("lc", "code", code="print('${loop.item}')")], "edges": []}
    batch_body = {"nodes": [_node("bc", "code", code="print('${batch.index}')")], "edges": []}
    nodes = [
        _node("s", "start"),
        _node("g", "aggregate", items=[{"name": "x", "value": "ok"}]),
        _node("l", "loop", items='["a","b"]', max_iterations=10, body=loop_body),
        _node("b", "batch", items='["p","q"]', concurrency=2, body=batch_body),
        _node("e", "end"),
    ]
    wf = _persist(nodes, _chain("s", "g", "l", "b", "e"))
    run = _wait_run(ws.run_workflow(wf["id"]))
    assert run["status"] == "success"
    assert run["nodes"]["g"]["output"] == {"x": "ok"}
    assert run["nodes"]["l"]["output"]["count"] == 2
    assert "a" in run["nodes"]["l"]["output"]["results"][0]["lc"]["stdout"]
    assert run["nodes"]["l"]["output"]["last"] == run["nodes"]["l"]["output"]["results"][1]
    assert run["nodes"]["b"]["output"]["count"] == 2
    assert "1" in run["nodes"]["b"]["output"]["results"][1]["bc"]["stdout"]
    assert run["nodes"]["b"]["output"]["last"] == run["nodes"]["b"]["output"]["results"][1]


def test_loop_subflow_start_end_bridge(iso_root):
    """子画布开始节点映射循环项，结束节点把子画布结果回传给外层。"""
    body = {
        "nodes": [
            _node("ls", "start", variables=[
                {"name": "cur", "type": "string", "value": "${loop.item}"},
            ]),
            _node("lc", "code", code="print('${ls.cur}')"),
            _node("le", "end", return_items=[{"name": "out", "value": "${lc.stdout}"}]),
        ],
        "edges": _chain("ls", "lc", "le"),
    }
    nodes = [
        _node("s", "start"),
        _node("l", "loop", items='["a","b"]', max_iterations=10, body=body),
        _node("e", "end"),
    ]
    wf = _persist(nodes, _chain("s", "l", "e"))
    run = _wait_run(ws.run_workflow(wf["id"]))
    assert run["status"] == "success"
    out = run["nodes"]["l"]["output"]
    assert out["count"] == 2
    assert "a" in out["results"][0]["le"]["out"]
    assert "b" in out["results"][1]["le"]["out"]
    assert out["last"] == out["results"][1]


def test_loop_by_count(iso_root):
    """指定循环次数：按 count 执行，item 为当前序号。"""
    body = {"nodes": [_node("lc", "code", code="print('${loop.index}')")], "edges": []}
    nodes = [
        _node("s", "start"),
        _node("l", "loop", loop_type="count", count=3, max_iterations=10, body=body),
        _node("e", "end"),
    ]
    wf = _persist(nodes, _chain("s", "l", "e"))
    run = _wait_run(ws.run_workflow(wf["id"]))
    assert run["status"] == "success"
    out = run["nodes"]["l"]["output"]
    assert out["count"] == 3
    for i in range(3):
        assert str(i) in out["results"][i]["lc"]["stdout"]
    assert out["last"] == out["results"][2]


def test_loop_infinite_uses_safety_limit(iso_root):
    """无限循环：未手动停止时按最大循环次数安全上限结束。"""
    body = {"nodes": [_node("dc", "delay", seconds=0.001)], "edges": []}
    nodes = [
        _node("s", "start"),
        _node("l", "loop", loop_type="infinite", max_iterations=3, body=body),
        _node("e", "end"),
    ]
    wf = _persist(nodes, _chain("s", "l", "e"))
    run = _wait_run(ws.run_workflow(wf["id"]))
    assert run["status"] == "success"
    assert run["nodes"]["l"]["output"]["count"] == 3


def test_llm_node_interpolates_prompt_and_returns_content(iso_root, monkeypatch):
    """AI 对话节点：提示词先插值，再调用模型并回传 content/model/usage。"""
    captured: dict = {}

    def fake_chat(prompt, **kwargs):
        captured["prompt"] = prompt
        captured.update(kwargs)
        return {"content": f"回复：{prompt}", "model": "fake-model", "usage": {"total_tokens": 8}}

    monkeypatch.setattr(ws.llm_service, "chat", fake_chat)
    nodes = [
        _node("s", "start", variables=[{"name": "topic", "type": "string", "value": "日报"}]),
        _node("a", "llm", prompt="请写${s.topic}", system_prompt="你是助手", model="fake-model", base_url="https://fake.example/v1", api_key="sk-test", temperature=0.3, max_input_tokens=4096, max_tokens=128, reasoning_effort="high", timeout=30),
        _node("e", "end"),
    ]
    wf = _persist(nodes, _chain("s", "a", "e"))
    run = _wait_run(ws.run_workflow(wf["id"]))
    assert run["status"] == "success"
    out = run["nodes"]["a"]["output"]
    assert out["content"] == "回复：请写日报"
    assert out["model"] == "fake-model"
    assert out["usage"]["total_tokens"] == 8
    assert captured["prompt"] == "请写日报"
    assert captured["system_prompt"] == "你是助手"
    assert captured["model"] == "fake-model"
    assert captured["base_url"] == "https://fake.example/v1"
    assert captured["api_key"] == "sk-test"
    assert captured["temperature"] == 0.3
    assert captured["max_input_tokens"] == 4096
    assert captured["max_tokens"] == 128
    assert captured["reasoning_effort"] == "high"


def test_llm_node_requires_own_config(iso_root):
    """AI 对话节点不再回退工作台设置：缺少节点自己的接口配置时直接失败。"""
    nodes = [
        _node("s", "start"),
        _node("a", "llm", prompt="你好"),
        _node("e", "end"),
    ]
    wf = _persist(nodes, _chain("s", "a", "e"))
    with pytest.raises(ws.WorkflowError) as exc:
        ws.run_workflow(wf["id"])
    assert exc.value.code == "WORKFLOW_INVALID"
    assert "接口地址" in exc.value.message


def test_llm_node_passes_interpolated_attachments(iso_root, monkeypatch):
    """附件值支持 ${节点.字段} 插值，并且允许仅附件、无提示词。"""
    captured: dict = {}

    def fake_chat(prompt, **kwargs):
        captured["prompt"] = prompt
        captured["attachments"] = kwargs.get("attachments")
        return {"content": "ok", "model": "m", "usage": {}}

    monkeypatch.setattr(ws.llm_service, "chat", fake_chat)
    nodes = [
        _node("s", "start", variables=[{"name": "path", "type": "file:image", "value": "D:/tmp/a.png"}]),
        _node("a", "llm", prompt="", model="m", base_url="https://fake.example/v1", api_key="sk-test",
              attachments=[{"name": "img", "type": "file:image", "value": "${s.path}"}]),
        _node("e", "end"),
    ]
    wf = _persist(nodes, _chain("s", "a", "e"))
    run = _wait_run(ws.run_workflow(wf["id"]))
    assert run["status"] == "success"
    assert captured["prompt"] == ""
    assert captured["attachments"] == [{"name": "img", "type": "file:image", "value": "D:/tmp/a.png"}]


def test_image_video_audio_nodes_dispatch(iso_root, monkeypatch):
    """图片 / 视频 / 音频模型节点能按类型分派并回传各自输出字段。"""
    monkeypatch.setattr(
        ws.llm_service, "generate_image",
        lambda *a, **k: {"url": "https://img", "b64_json": "", "revised_prompt": ""},
    )
    monkeypatch.setattr(
        ws.llm_service, "generate_video",
        lambda *a, **k: {"url": "https://vid", "task_id": "t1", "status": "completed"},
    )
    monkeypatch.setattr(
        ws.llm_service, "generate_audio",
        lambda *a, **k: {"path": "/tmp/a.mp3", "format": "mp3", "model": "fake"},
    )
    nodes = [
        _node("s", "start"),
        _node("i", "image_ai", prompt="一只猫", size="1024x1024", n=1),
        _node("v", "video_ai", prompt="一段海浪", size="1280x720", seconds=2),
        _node("a", "audio_ai", text="你好", voice="alloy", format="mp3"),
        _node("e", "end"),
    ]
    wf = _persist(nodes, _chain("s", "i", "v", "a", "e"))
    run = _wait_run(ws.run_workflow(wf["id"]))
    assert run["status"] == "success"
    assert run["nodes"]["i"]["output"]["url"] == "https://img"
    assert run["nodes"]["v"]["output"]["task_id"] == "t1"
    assert run["nodes"]["a"]["output"]["path"] == "/tmp/a.mp3"


def test_code_value_coerce_supports_file_and_array_subtypes():
    """代码节点入参支持 Array<...>、File 子类型、Time 等新类型。"""
    assert ws._coerce_code_value("[1, 2, 3]", "array<integer>") == [1, 2, 3]
    assert ws._coerce_code_value('["a.png"]', "array<file:image>") == ["a.png"]
    assert ws._coerce_code_value("cover.png", "file:image") == "cover.png"
    assert ws._coerce_code_value("2026-12-04", "time") == "2026-12-04"
    assert ws._coerce_code_value('{"a": 1}', "object") == {"a": 1}


def test_validate_note_without_edges_ok(iso_root):
    """含无边便利贴的工作流：note 无边、无必填项，校验通过。"""
    note = _node("n1", "note", content="这是一条便利贴", color="purple")
    assert ws.validate_workflow(_wf([_node("s", "start"), note, _node("e", "end")], [])) == []


def test_validate_edge_connecting_note_rejected(iso_root):
    """便利贴不能连线：source 或 target 为 note 的边报"便利贴"错误。"""
    note = _node("n1", "note", content="x")
    # source 是 note
    errors = ws.validate_workflow(
        _wf([_node("s", "start"), note, _node("e", "end")],
            [{"id": "e1", "source": "n1", "target": "e"}]))
    assert any("便利贴" in e for e in errors)
    # target 是 note
    errors = ws.validate_workflow(
        _wf([_node("s", "start"), note, _node("e", "end")],
            [{"id": "e1", "source": "s", "target": "n1"}]))
    assert any("便利贴" in e for e in errors)


def test_validate_container_body_note_rejected(iso_root):
    """loop / batch / async_task 的子画布不允许包含 note。"""
    for ctype in ("loop", "batch", "async_task"):
        body = {"nodes": [
            _node("s2", "start"),
            _node("n2", "note", content="子画布里的便利贴"),
            _node("e2", "end"),
        ], "edges": []}
        if ctype == "loop":
            container = _node("l", "loop", loop_type="count", count=1, body=body)
        elif ctype == "batch":
            container = _node("b", "batch", items="", concurrency=1, body=body)
        else:
            container = _node("a", "async_task", timeout=30, body=body)
        errors = ws.validate_workflow(_wf([_node("s", "start"), container], []))
        assert any("子画布" in e and "便利贴" in e for e in errors), (
            f"{ctype} 子画布含 note 应报错，实际：{errors}")


def test_run_note_not_in_execution_records(iso_root):
    """含 note 的工作流运行成功：note 不在 run['nodes']，其他节点正常执行。"""
    note = _node("n1", "note", content="运行记录里不该出现我")
    wf = _persist(
        [_node("s", "start"), note, _node("d", "delay", seconds=0.01), _node("e", "end")],
        _chain("s", "d", "e"))
    run = _wait_run(ws.run_workflow(wf["id"]))
    assert run["status"] == "success"
    assert run["nodes"]["s"]["status"] == "success"
    assert run["nodes"]["d"]["status"] == "success"
    assert run["nodes"]["e"]["status"] == "success"
    assert "n1" not in run["nodes"], "note 节点不应出现在运行记录中"
    # _topo_order 直接验证
    order = ws._topo_order(wf)
    assert "n1" not in order


def test_group_without_edges_ok_and_not_executed(iso_root):
    """含无边 group 分组的工作流：校验通过、不进执行序、运行成功且 end 输出一致。"""
    base = _persist([_node("s", "start"), _node("e", "end")], _chain("s", "e"))
    base_run = _wait_run(ws.run_workflow(base["id"]))
    assert base_run["status"] == "success"

    group = _node("g1", "group", label="分组", width=520, height=360)
    wf = _persist([_node("s", "start"), group, _node("e", "end")], _chain("s", "e"))
    assert ws.validate_workflow(wf, check_tools=False) == []
    assert "g1" not in ws._topo_order(wf)

    run = _wait_run(ws.run_workflow(wf["id"]))
    assert run["status"] == "success"
    assert "g1" not in run["nodes"]
    assert run["nodes"]["e"]["status"] == "success"
    assert run["nodes"]["e"]["output"] == base_run["nodes"]["e"]["output"]


def test_validate_edge_connecting_group_rejected(iso_root):
    """分组容器不能连线：source 或 target 为 group 的边报"分组"错误。"""
    group = _node("g1", "group", label="分组")
    # source 是 group
    errors = ws.validate_workflow(
        _wf([_node("s", "start"), group, _node("e", "end")],
            [{"id": "e1", "source": "g1", "target": "e"}]))
    assert any("连接了分组节点" in e for e in errors), errors
    # target 是 group
    errors = ws.validate_workflow(
        _wf([_node("s", "start"), group, _node("e", "end")],
            [{"id": "e1", "source": "s", "target": "g1"}]))
    assert any("连接了分组节点" in e for e in errors), errors


def test_validate_container_body_group_rejected(iso_root):
    """loop / batch / async_task 的子画布不允许包含 group。"""
    for ctype in ("loop", "batch", "async_task"):
        body = {"nodes": [
            _node("s2", "start"),
            _node("g2", "group", label="子画布分组"),
            _node("e2", "end"),
        ], "edges": []}
        if ctype == "loop":
            container = _node("l", "loop", loop_type="count", count=1, body=body)
        elif ctype == "batch":
            container = _node("b", "batch", items="", concurrency=1, body=body)
        else:
            container = _node("a", "async_task", timeout=30, body=body)
        errors = ws.validate_workflow(_wf([_node("s", "start"), container], []))
        assert any("子画布" in e and "分组" in e for e in errors), (
            f"{ctype} 子画布含 group 应报错，实际：{errors}")


def test_async_task_result_is_written_back(iso_root):
    body = {"nodes": [_node("ac", "code", code="print('async-ok')")], "edges": []}
    nodes = [
        _node("s", "start"),
        _node("a", "async_task", timeout=5, body=body),
        _node("e", "end"),
    ]
    wf = _persist(nodes, _chain("s", "a", "e"))
    run = _wait_run(ws.run_workflow(wf["id"]))
    assert run["status"] == "success"
    out = run["nodes"]["a"]["output"]
    assert out["status"] == "success"
    assert "async-ok" in out["result"]["ac"]["stdout"]


def test_async_task_failure_fails_main_run(iso_root):
    body = {"nodes": [_node("ac", "code", code="import sys\nsys.exit(3)")], "edges": []}
    nodes = [
        _node("s", "start"),
        _node("a", "async_task", timeout=5, body=body),
        _node("e", "end"),
    ]
    wf = _persist(nodes, _chain("s", "a", "e"))
    run = _wait_run(ws.run_workflow(wf["id"]))
    assert run["status"] == "failed"
    assert run["nodes"]["a"]["error"]["code"] == "SUBFLOW_FAILED"


def test_http_rejects_file_and_metadata_urls(iso_root):
    with pytest.raises(ws.WorkflowError) as exc:
        ws._run_http({"url": "file:///C:/Windows/win.ini"}, 5)
    assert exc.value.code == "NODE_HTTP_FAILED"
    with pytest.raises(ws.WorkflowError) as exc:
        ws._run_http({"url": "http://169.254.169.254/latest/meta-data/"}, 5)
    assert exc.value.code == "NODE_HTTP_FAILED"


def test_run_records_mask_api_key(iso_root, monkeypatch):
    monkeypatch.setattr(
        ws.llm_service, "chat",
        lambda *a, **k: {"content": "ok", "model": "m", "usage": {}},
    )
    nodes = [
        _node("s", "start"),
        _node("a", "llm", prompt="hi", model="m",
              base_url="https://fake.example/v1", api_key="sk-secret"),
        _node("e", "end"),
    ]
    wf = _persist(nodes, _chain("s", "a", "e"))
    run = _wait_run(ws.run_workflow(wf["id"]))
    assert run["status"] == "success"
    assert run["nodes"]["a"]["input"]["api_key"] == "***"


def test_code_node_supports_async_main(iso_root):
    code = "async def main():\n    return {'ok': True, 'value': 42}"
    nodes = [_node("s", "start"), _node("c", "code", code=code), _node("e", "end")]
    wf = _persist(nodes, _chain("s", "c", "e"))
    run = _wait_run(ws.run_workflow(wf["id"]))
    assert run["status"] == "success"
    out = run["nodes"]["c"]["output"]
    assert out["ok"] is True
    assert out["value"] == 42


def test_code_node_skips_variable_interpolation(iso_root):
    code = "print('${not_a_real_variable}')"
    nodes = [_node("s", "start"), _node("c", "code", code=code), _node("e", "end")]
    wf = _persist(nodes, _chain("s", "c", "e"))
    run = _wait_run(ws.run_workflow(wf["id"]))
    assert run["status"] == "success"
    assert "${not_a_real_variable}" in run["nodes"]["c"]["output"]["stdout"]


def test_interpolation_supports_dollar_escape_and_if_mixed_text():
    assert ws._interpolate("$${a.b}", {}) == "${a.b}"
    assert ws._if_operand("v-${n.x}", {"n": {"x": "1"}}) == "v-1"


# ---- 作用域变量（global / local）----
def test_create_initializes_variables(iso_root):
    wf = ws.create_workflow("变量初始化")
    assert wf["variables"] == []
    assert ws.get_workflow(wf["id"])["variables"] == []


def test_save_and_load_local_variables(iso_root):
    wf = ws.create_workflow("局部变量")
    wf["variables"] = [
        {"name": "city", "type": "string", "value": "北京", "description": "城市"},
        {"name": "count", "type": "integer", "value": 3},
    ]
    saved = ws.save_workflow(wf)
    assert saved["variables"] == [
        {"name": "city", "type": "string", "value": "北京", "description": "城市"},
        {"name": "count", "type": "integer", "value": "3", "description": ""},
    ]
    assert ws.get_workflow(wf["id"])["variables"] == saved["variables"]


def test_local_variables_strict_and_autosave(iso_root):
    """严格保存拦截非法名称；自动保存保留编辑中的中间态。"""
    wf = ws.create_workflow("变量校验")
    wf["variables"] = [{"name": "bad.name", "type": "string", "value": "x"}]
    with pytest.raises(ws.WorkflowError) as e:
        ws.save_workflow(wf)
    assert e.value.code == "WORKFLOW_INVALID"

    auto = ws.save_workflow(wf, strict=False)
    assert auto["variables"][0]["name"] == "bad.name"


def test_run_interpolates_global_and_local(iso_root):
    gvs.save_variables([
        {"name": "api_base", "type": "string", "value": "https://api", "description": ""},
    ])
    wf = _persist(
        [_node("s", "start"),
         _node("c", "code", code="print('${global.api_base}|${local.city}')"),
         _node("e", "end")],
        _chain("s", "c", "e"),
        variables=[{"name": "city", "type": "string", "value": "北京"}],
    )
    run = _wait_run(ws.run_workflow(wf["id"]))
    assert run["status"] == "success"
    stdout = run["nodes"]["c"]["output"]["stdout"]
    assert "https://api" in stdout and "北京" in stdout


def test_if_uses_scope_variable_types(iso_root):
    """整段引用保留声明类型：boolean 与 true 比较、number 按数值比较。"""
    nodes = [
        _node("s", "start"),
        _node("f1", "if", left="${local.enable}", operator="==", right="true"),
        _node("f2", "if", left="${local.threshold}", operator=">", right="5"),
        _node("e", "end"),
    ]
    edges = [
        {"id": "e0", "source": "s", "target": "f1"},
        {"id": "e1", "source": "f1", "target": "f2", "sourceHandle": "true"},
        {"id": "e2", "source": "f2", "target": "e", "sourceHandle": "true"},
    ]
    wf = _persist(nodes, edges, variables=[
        {"name": "enable", "type": "boolean", "value": "true"},
        {"name": "threshold", "type": "number", "value": "10"},
    ])
    run = _wait_run(ws.run_workflow(wf["id"]))
    assert run["status"] == "success"
    assert run["nodes"]["f1"]["output"]["branch"] == "true"
    assert run["nodes"]["f2"]["output"]["branch"] == "true"
    assert run["nodes"]["e"]["status"] == "success"


def test_loop_subgraph_inherits_local_variables(iso_root):
    body = {
        "nodes": [_node("lc", "code", code="print('${local.prefix}-${loop.index}')")],
        "edges": [],
    }
    nodes = [
        _node("s", "start"),
        _node("l", "loop", items='["a","b"]', max_iterations=10, body=body),
        _node("e", "end"),
    ]
    wf = _persist(nodes, _chain("s", "l", "e"),
                  variables=[{"name": "prefix", "type": "string", "value": "P"}])
    run = _wait_run(ws.run_workflow(wf["id"]))
    assert run["status"] == "success"
    results = run["nodes"]["l"]["output"]["results"]
    assert "P-0" in results[0]["lc"]["stdout"]
    assert "P-1" in results[1]["lc"]["stdout"]


def test_run_missing_global_variable_rejected_before_start(iso_root):
    wf = _persist(
        [_node("s", "start"), _node("d", "delay", seconds="${global.not_exist}"),
         _node("e", "end")],
        _chain("s", "d", "e"))
    with pytest.raises(ws.WorkflowError) as ei:
        ws.run_workflow(wf["id"])
    assert ei.value.code == "WORKFLOW_INVALID"
    assert "${global.not_exist}" in ei.value.message


def test_validate_rejects_reserved_scope_node_ids(iso_root):
    for nid in ("global", "local"):
        wf = _wf(
            [_node("s", "start"), _node(nid, "delay", seconds=0.01), _node("e", "end")],
            _chain("s", nid, "e"))
        errors = ws.validate_workflow(wf, check_tools=False)
        assert any("保留名" in e and nid in e for e in errors)


# ---- 工作流调用节点 ----
def _call_node(nid: str, target_id: str, inputs: list | None = None, **extra) -> dict:
    return _node(nid, "workflow", workflow_id=target_id, workflow_name="目标",
                 inputs=inputs or [], **extra)


def _wait_node_status(run_id: str, nid: str, status: str, timeout: float = 5.0) -> dict:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        run = ws.get_run_status(run_id)
        if run and (run["nodes"].get(nid) or {}).get("status") == status:
            return run
        time.sleep(0.02)
    raise AssertionError(
        f"节点 {nid} 未在 {timeout}s 内进入 {status}：{ws.get_run_status(run_id)}")


def test_workflow_call_normal_and_output(iso_root):
    target = _persist([
        _node("bs", "start", variables=[
            {"name": "city", "type": "string", "value": "", "required": True}]),
        _node("be", "end", return_items=[
            {"name": "answer", "value": "你好 ${bs.city}"}]),
    ], _chain("bs", "be"))
    caller = _persist([
        _node("s", "start", variables=[
            {"name": "city", "type": "string", "value": "北京"}]),
        _call_node("wf1", target["id"], inputs=[
            {"name": "city", "type": "string", "value": "${s.city}"}]),
        _node("e", "end", return_items=[
            {"name": "final", "value": "${wf1.answer}"}]),
    ], _chain("s", "wf1", "e"))

    run = _wait_run(ws.run_workflow(caller["id"]))
    assert run["status"] == "success"
    out = run["nodes"]["wf1"]["output"]
    assert out["answer"] == "你好 北京"
    assert out["__workflow_id"] == target["id"]
    assert out["__workflow_name"] == target["name"]
    assert out["__end_node_id"] == "be"
    assert out["__end_nodes"]["be"] == {"answer": "你好 北京"}
    assert isinstance(out["__elapsed_ms"], int) and out["__elapsed_ms"] >= 0
    assert run["nodes"]["e"]["output"] == {"final": "你好 北京"}


def test_workflow_call_object_input_passthrough(iso_root):
    target = _persist([
        _node("bs", "start", variables=[
            {"name": "obj", "type": "object", "value": {}}]),
        _node("be", "end", return_items=[{"name": "obj", "value": "${bs.obj}"}]),
    ], _chain("bs", "be"))
    caller = _persist([
        _node("s", "start", variables=[
            {"name": "obj", "type": "object", "value": {"a": 1, "b": [2, 3]}}]),
        _call_node("wf1", target["id"], inputs=[
            {"name": "obj", "type": "object", "value": "${s.obj}"}]),
        _node("e", "end"),
    ], _chain("s", "wf1", "e"))

    run = _wait_run(ws.run_workflow(caller["id"]))
    assert run["status"] == "success"
    assert run["nodes"]["wf1"]["output"]["obj"] == {"a": 1, "b": [2, 3]}


# ---- 第二层：工作流任意步骤暂停/恢复 + 操作日志 + 状态持久化 ----
def test_pause_resume_with_operation_log_and_persistence(iso_root):
    wf = _persist(
        [_node("s", "start"),
         _node("d1", "delay", seconds=0.3),
         _node("d2", "delay", seconds=0.02),
         _node("e", "end")],
        _chain("s", "d1", "d2", "e"))
    events = []
    run_id = ws.run_workflow(wf["id"], emit=lambda ev, p: events.append((ev, p)))
    _wait_node_status(run_id, "d1", "running")

    # 指定节点已开始执行时拒绝「节点前暂停」，避免语义落空
    with pytest.raises(ws.WorkflowError) as ei:
        ws.pause_run(run_id, "d1")
    assert ei.value.code == "RUN_PAUSE_TARGET_INVALID"

    r = ws.pause_run(run_id, "d2", reason="等待人工确认")
    assert r == {"ok": True, "run_id": run_id, "paused": True,
                 "pause_target": "d2", "already": False}
    # 幂等：重复请求同一目标不重复记日志、不重复发事件
    r2 = ws.pause_run(run_id, "d2", reason="等待人工确认")
    assert r2["already"] is True

    _wait_node_status(run_id, "d1", "success")
    time.sleep(0.12)
    snap = ws.get_run_status(run_id)
    assert snap["status"] == "running"
    assert snap["paused"] is True
    assert snap["pause_target"] == "d2"
    assert snap["finished_at"] is None
    assert snap["nodes"]["d2"]["status"] == "pending"
    assert any("暂停状态" in line for line in snap["nodes"]["d2"]["logs"])

    # 状态持久化：磁盘快照包含暂停标记与操作日志
    state_file = iso_root / "data" / "run_states" / f"{run_id}.json"
    assert state_file.is_file()
    disk = json.loads(state_file.read_text(encoding="utf-8"))
    assert disk["run_id"] == run_id
    assert disk["paused"] is True
    assert disk["pause_target"] == "d2"
    assert [op["action"] for op in disk["operation_log"]] == ["run_started", "pause"]
    assert disk["operation_log"][1]["node_id"] == "d2"
    assert disk["operation_log"][1]["reason"] == "等待人工确认"

    rr = ws.resume_run(run_id)
    assert rr == {"ok": True, "run_id": run_id, "paused": False, "resumed": True}
    run = _wait_run(run_id)
    assert run["status"] == "success"
    assert run["nodes"]["d2"]["status"] == "success"
    assert run["paused"] is False
    assert run["pause_target"] is None
    assert [op["action"] for op in run["operation_log"]] == [
        "run_started", "pause", "resume", "run_finished"]
    assert run["operation_log"][1]["node_id"] == "d2"

    names = [e[0] for e in events]
    assert "workflow.run.paused" in names
    assert "workflow.run.resumed" in names
    paused_evt = next(p for ev, p in events if ev == "workflow.run.paused")
    assert paused_evt["run_id"] == run_id
    assert paused_evt["node_id"] == "d2"
    assert paused_evt["paused"] is True
    resumed_evt = next(p for ev, p in events if ev == "workflow.run.resumed")
    assert resumed_evt["paused"] is False

    disk2 = json.loads(state_file.read_text(encoding="utf-8"))
    assert disk2["status"] == "success"
    assert disk2["paused"] is False
    assert [op["action"] for op in disk2["operation_log"]] == [
        "run_started", "pause", "resume", "run_finished"]


def test_pause_immediate_blocks_next_node_and_cancel_releases(iso_root):
    wf = _persist(
        [_node("s", "start"),
         _node("d1", "delay", seconds=0.15),
         _node("d2", "delay", seconds=10),
         _node("e", "end")],
        _chain("s", "d1", "d2", "e"))
    run_id = ws.run_workflow(wf["id"])
    r = ws.pause_run(run_id, reason="立即暂停")
    assert r["paused"] is True and r["pause_target"] is None

    # 立即暂停在下一个节点边界生效：10s 延时节点始终未开始
    time.sleep(0.45)
    snap = ws.get_run_status(run_id)
    assert snap["status"] == "running"
    assert snap["paused"] is True
    assert snap["nodes"]["d2"]["status"] == "pending"

    assert ws.cancel_run(run_id) == {"ok": True}
    run = _wait_run(run_id)
    assert run["status"] == "cancelled"
    assert run["paused"] is False
    assert run["nodes"]["d2"]["status"] in ("cancelled", "skipped")
    actions = [op["action"] for op in run["operation_log"]]
    assert actions[:2] == ["run_started", "pause"]
    assert "cancel" in actions
    assert actions[-1] == "run_finished"
    assert run["operation_log"][-1]["status"] == "cancelled"


def test_pause_resume_error_cases(iso_root):
    with pytest.raises(ws.WorkflowError) as ei:
        ws.pause_run("nope")
    assert ei.value.code == "RUN_NOT_FOUND"
    with pytest.raises(ws.WorkflowError) as ei:
        ws.resume_run("nope")
    assert ei.value.code == "RUN_NOT_FOUND"

    wf = _persist(
        [_node("s", "start"), _node("d", "delay", seconds=0.3), _node("e", "end")],
        _chain("s", "d", "e"))
    run_id = ws.run_workflow(wf["id"])
    # 未暂停时恢复：幂等返回 resumed=False
    rr = ws.resume_run(run_id)
    assert rr["ok"] is True and rr["resumed"] is False
    with pytest.raises(ws.WorkflowError) as ei:
        ws.pause_run(run_id, "ghost")
    assert ei.value.code == "RUN_NODE_NOT_FOUND"
    _wait_run(run_id)
    with pytest.raises(ws.WorkflowError) as ei:
        ws.pause_run(run_id)
    assert ei.value.code == "RUN_NOT_RUNNING"
    with pytest.raises(ws.WorkflowError) as ei:
        ws.resume_run(run_id)
    assert ei.value.code == "RUN_NOT_RUNNING"


def test_persisted_run_status_fallback_when_evicted(iso_root):
    wf = _persist(
        [_node("s", "start"), _node("d", "delay", seconds=0.01), _node("e", "end")],
        _chain("s", "d", "e"))
    run_id = ws.run_workflow(wf["id"])
    _wait_run(run_id)
    state_file = iso_root / "data" / "run_states" / f"{run_id}.json"
    assert state_file.is_file()

    saved = dict(ws._runs)
    try:
        ws._runs.pop(run_id, None)
        loaded = ws.get_run_status(run_id)
        assert loaded is not None
        assert loaded["run_id"] == run_id
        assert loaded["status"] == "success"
        assert loaded["nodes"]["d"]["status"] == "success"
        assert "operation_log" in loaded and "fanouts" in loaded
        assert any(item["run_id"] == run_id for item in ws.list_runs(wf["id"]))
    finally:
        ws._runs.clear()
        ws._runs.update(saved)


# ---- 第二层：运行时 fan-out（子流程 / 子 Agent / 浏览器）----
def _fanout_subflow_body() -> dict:
    return {
        "nodes": [
            {"id": "bs", "type": "start", "x": 0, "y": 0, "data": {}},
            {"id": "be", "type": "end", "x": 0, "y": 0, "data": {
                "return_mode": "vars",
                "return_items": [
                    {"name": "idx", "value": "${fanout.index}"},
                    {"name": "item", "value": "${fanout.item}"},
                    {"name": "length", "value": "${fanout.length}"},
                ],
            }},
        ],
        "edges": [{"id": "be1", "source": "bs", "target": "be"}],
    }


def test_fanout_subflow_concurrent_aggregate_and_persist(iso_root, monkeypatch):
    import threading as _threading

    wf = _persist(
        [_node("s", "start"),
         _node("f", "fanout", mode="subflow",
               items=[{"key": "a", "v": 1}, {"key": "b", "v": 2}, {"key": "c", "v": 3}],
               concurrency=3, allow_partial=False, body=_fanout_subflow_body()),
         _node("e", "end")],
        _chain("s", "f", "e"))
    orig = ws._run_subgraph
    lock = _threading.Lock()
    state = {"active": 0, "max": 0}

    def wrapped(run, data, extra, label):
        with lock:
            state["active"] += 1
            state["max"] = max(state["max"], state["active"])
        try:
            time.sleep(0.06)
            return orig(run, data, extra, label)
        finally:
            with lock:
                state["active"] -= 1

    monkeypatch.setattr(ws, "_run_subgraph", wrapped)
    events = []
    run_id = ws.run_workflow(wf["id"], emit=lambda ev, p: events.append((ev, p)))
    run = _wait_run(run_id)
    assert run["status"] == "success"
    assert state["max"] >= 2  # 多分支真实并发

    out = run["nodes"]["f"]["output"]
    assert out["status"] == "success"
    assert out["total"] == 3 and out["succeeded"] == 3 and out["failed"] == 0
    assert [r["key"] for r in out["results"]] == ["a", "b", "c"]
    for i, item in enumerate(out["results"]):
        assert item["status"] == "success"
        payload = item["output"]["be"]
        assert payload["idx"] == i
        assert payload["item"] == {"key": "abc"[i], "v": i + 1}
        assert payload["length"] == 3
    assert out["errors"] == []

    entry = run["fanouts"][out["fanout_id"]]
    assert entry["status"] == "success"
    assert entry["total"] == 3
    assert entry["summary"] == {"total": 3, "pending": 0, "running": 0,
                                "success": 3, "failed": 0, "cancelled": 0}
    assert all(child["status"] == "success" for child in entry["children"])
    fans = [p for ev, p in events if ev == "workflow.fanout.updated"]
    assert fans
    assert fans[-1]["fanout"]["status"] == "success"
    assert fans[-1]["fanout"]["summary"]["success"] == 3
    assert any("并行扇出开始" in line for line in run["nodes"]["f"]["logs"])
    assert any("并行扇出结束" in line for line in run["nodes"]["f"]["logs"])

    state_file = iso_root / "data" / "run_states" / f"{run_id}.json"
    disk = json.loads(state_file.read_text(encoding="utf-8"))
    assert disk["fanouts"][out["fanout_id"]]["status"] == "success"


def test_fanout_agent_concurrent_prompt_and_partial(iso_root, monkeypatch):
    import threading as _threading
    from bridge import agent_service

    lock = _threading.Lock()
    state = {"now": 0, "max": 0}
    calls: list[str] = []

    def fake_run_agent(data, **kwargs):
        prompt = str(data.get("prompt") or "")
        with lock:
            calls.append(prompt)
            state["now"] += 1
            state["max"] = max(state["max"], state["now"])
        try:
            time.sleep(0.06)
            if "FAIL" in prompt:
                raise agent_service.AgentError("LLM_ERROR", "模拟失败")
            return {"content": f"ok:{prompt}", "model": "m", "usage": {},
                    "steps": [], "truncated": False, "warnings": []}
        finally:
            with lock:
                state["now"] -= 1

    monkeypatch.setattr(agent_service, "run_agent", fake_run_agent)
    items = [{"key": "a", "q": "Q1"}, {"key": "b", "q": "FAIL"}, {"key": "c", "q": "Q3"}]
    common = dict(mode="agent", items=items, concurrency=3, timeout=10,
                  prompt="处理 ${fanout.item.q} @${fanout.index}",
                  model="m", base_url="http://local")

    # 严格模式：任一子任务失败 → 节点失败，但保留完整聚合输出
    wf = _persist(
        [_node("s", "start"), _node("f", "fanout", **common), _node("e", "end")],
        _chain("s", "f", "e"))
    run = _wait_run(ws.run_workflow(wf["id"]))
    assert run["status"] == "failed"
    rec = run["nodes"]["f"]
    assert rec["status"] == "failed"
    assert rec["error"]["code"] == "NODE_FANOUT_FAILED"
    out = rec["output"]
    assert out["status"] == "failed"
    assert out["total"] == 3 and out["succeeded"] == 2 and out["failed"] == 1
    assert [r["key"] for r in out["results"]] == ["a", "b", "c"]
    assert out["results"][0]["output"]["content"] == "ok:处理 Q1 @0"
    assert out["results"][1]["error"]["message"] == "模拟失败"
    assert out["errors"] == [{"index": 1, "key": "b", "code": "LLM_ERROR",
                              "message": "模拟失败"}]
    assert state["max"] >= 2
    assert "处理 Q1 @0" in calls and any("FAIL" in c for c in calls)
    entry = run["fanouts"][out["fanout_id"]]
    assert entry["status"] == "failed"
    assert entry["summary"]["success"] == 2 and entry["summary"]["failed"] == 1

    # 允许部分成功：节点与运行均成功，输出 status=partial
    wf2 = _persist(
        [_node("s", "start"),
         _node("f", "fanout", **{**common, "allow_partial": True}),
         _node("e", "end")],
        _chain("s", "f", "e"))
    run2 = _wait_run(ws.run_workflow(wf2["id"]))
    assert run2["status"] == "success"
    rec2 = run2["nodes"]["f"]
    assert rec2["status"] == "success"
    assert rec2["output"]["status"] == "partial"
    assert rec2["output"]["succeeded"] == 2 and rec2["output"]["failed"] == 1


def test_fanout_browser_isolated_tabs_steps_and_release(iso_root, monkeypatch, win32):
    tabs: list[str] = []
    navs: list[tuple] = []
    released: list[str] = []

    def ensure(tab_id, url="about:blank"):
        tabs.append(tab_id)
        return {"tab_id": tab_id}

    def navigate(tab_id, url, timeout=30, cancel_event=None):
        navs.append((tab_id, url))
        return {"url": url, "title": f"title:{url}"}

    def extract(tab_id, selector, mode="text", attr="", timeout=15):
        return {"value": f"{tab_id}|{selector}|{mode}"}

    def release(tab_id):
        released.append(tab_id)
        return {"tab_id": tab_id}

    monkeypatch.setattr(ws.browser_automation, "ensure_session", ensure)
    monkeypatch.setattr(ws.browser_automation, "navigate", navigate)
    monkeypatch.setattr(ws.browser_automation, "extract", extract)
    monkeypatch.setattr(ws.browser_automation, "release_session", release)

    items = [{"key": "a", "url": "https://a.example/"},
             {"key": "b", "url": "https://b.example/"}]
    wf = _persist(
        [_node("s", "start"),
         _node("f", "fanout", mode="browser", items=items, concurrency=2,
               steps=[{"action": "open", "url": "${fanout.item.url}"},
                      {"action": "extract", "selector": "h1", "mode": "text"}]),
         _node("e", "end")],
        _chain("s", "f", "e"))
    events = []
    run_id = ws.run_workflow(wf["id"], emit=lambda ev, p: events.append((ev, p)))
    run = _wait_run(run_id)
    assert run["status"] == "success"
    out = run["nodes"]["f"]["output"]
    assert out["status"] == "success"
    assert out["total"] == 2 and out["succeeded"] == 2
    assert [r["key"] for r in out["results"]] == ["a", "b"]

    # 每个子任务独立 tab 会话（#fan 后缀），互不串扰
    assert len(set(tabs)) == 2
    assert all("#fan" in tab for tab in tabs)
    assert len({tab for tab, _url in navs}) == 2
    assert {url for _tab, url in navs} == {"https://a.example/", "https://b.example/"}
    for item in out["results"]:
        steps = item["output"]["steps"]
        assert steps[0]["action"] == "open"
        assert steps[0]["output"]["url"] in ("https://a.example/", "https://b.example/")
        assert steps[1]["action"] == "extract"
        assert steps[1]["output"]["value"].endswith("|h1|text")
    # 完成后释放宿主（登录态在 profile 目录，不受影响）
    assert len(released) == 2
    assert set(released) == {tab for tab, _url in navs}
    assert any(ev == "workflow.fanout.updated" for ev, _p in events)


def test_validate_fanout_node_config(iso_root):
    def _check(node):
        wf = _wf([_node("s", "start"), node, _node("e", "end")], _chain("s", "f", "e"))
        return ws.validate_workflow(wf, check_tools=True)

    errors = _check(_node("f", "fanout", mode="bogus", items="[]"))
    assert any("mode 无效" in e for e in errors)

    errors = _check(_node("f", "fanout", mode="agent", items="[]"))
    assert any("任务提示词" in e for e in errors)
    assert any("模型" in e for e in errors)
    assert any("接口地址" in e for e in errors)

    errors = _check(_node("f", "fanout", mode="browser", items="[]",
                          steps=[{"action": "click"}]))
    assert any("缺少 selector" in e for e in errors)
    errors = _check(_node("f", "fanout", mode="browser", items="[]"))
    assert any("缺少 steps 或 url" in e for e in errors)

    errors = _check(_node("f", "fanout", mode="subflow", items="[]",
                          body={"nodes": [], "edges": []}))
    assert any("缺少子画布节点" in e for e in errors)


def test_workflow_call_required_input_missing(iso_root):
    target = _persist([
        _node("bs", "start", variables=[
            {"name": "city", "type": "string", "value": "", "required": True}]),
        _node("be", "end"),
    ], _chain("bs", "be"))
    caller = _persist([
        _node("s", "start"),
        _call_node("wf1", target["id"]),
        _node("e", "end"),
    ], _chain("s", "wf1", "e"))

    with pytest.raises(ws.WorkflowError) as e:
        ws.run_workflow(caller["id"])
    assert e.value.code == "WORKFLOW_INVALID"
    assert "必填输入" in e.value.message and "city" in e.value.message


def test_workflow_call_required_uses_target_default(iso_root):
    target = _persist([
        _node("bs", "start", variables=[
            {"name": "city", "type": "string", "value": "默认城市", "required": True}]),
        _node("be", "end", return_items=[{"name": "answer", "value": "${bs.city}"}]),
    ], _chain("bs", "be"))
    caller = _persist([
        _node("s", "start"),
        _call_node("wf1", target["id"]),
        _node("e", "end"),
    ], _chain("s", "wf1", "e"))

    run = _wait_run(ws.run_workflow(caller["id"]))
    assert run["status"] == "success"
    assert run["nodes"]["wf1"]["output"]["answer"] == "默认城市"


def test_workflow_call_unknown_mapping(iso_root):
    target = _persist([
        _node("bs", "start", variables=[{"name": "city", "type": "string", "value": ""}]),
        _node("be", "end"),
    ], _chain("bs", "be"))
    caller = _persist([
        _node("s", "start"),
        _call_node("wf1", target["id"], inputs=[
            {"name": "ghost", "type": "string", "value": "x"}]),
        _node("e", "end"),
    ], _chain("s", "wf1", "e"))

    with pytest.raises(ws.WorkflowError) as e:
        ws.run_workflow(caller["id"])
    assert e.value.code == "WORKFLOW_INVALID"
    assert "ghost" in e.value.message and "不存在" in e.value.message


def test_workflow_call_target_missing(iso_root):
    caller = _persist([
        _node("s", "start"),
        _call_node("wf1", "deadbeefdeadbeef"),
        _node("e", "end"),
    ], _chain("s", "wf1", "e"))

    with pytest.raises(ws.WorkflowError) as e:
        ws.run_workflow(caller["id"])
    assert e.value.code == "WORKFLOW_INVALID"
    assert "目标工作流不存在" in e.value.message


def test_workflow_call_self_rejected(iso_root):
    wf = ws.create_workflow("自调用")
    wf["nodes"] = [_node("s", "start"),
                   _call_node("w", wf["id"]),
                   _node("e", "end")]
    wf["edges"] = _chain("s", "w", "e")
    ws.save_workflow(wf, strict=False)

    with pytest.raises(ws.WorkflowError) as e:
        ws.run_workflow(wf["id"])
    assert e.value.code == "WORKFLOW_CALL_INVALID"
    assert "自身" in e.value.message


def test_workflow_call_cycle_rejected(iso_root):
    a = ws.create_workflow("A")
    b = ws.create_workflow("B")
    a["nodes"] = [_node("s", "start"), _call_node("wa", b["id"]), _node("e", "end")]
    a["edges"] = _chain("s", "wa", "e")
    b["nodes"] = [_node("s2", "start"), _call_node("wb", a["id"]), _node("e2", "end")]
    b["edges"] = _chain("s2", "wb", "e2")
    ws.save_workflow(a, strict=False)
    ws.save_workflow(b, strict=False)

    with pytest.raises(ws.WorkflowError) as e:
        ws.run_workflow(a["id"])
    assert e.value.code == "WORKFLOW_CALL_CYCLE"
    assert "循环调用" in e.value.message


def test_workflow_call_depth_exceeded(iso_root):
    chain = [ws.create_workflow(f"W{i}") for i in range(6)]
    for i, wf in enumerate(chain):
        if i + 1 < len(chain):
            wf["nodes"] = [_node("s", "start"),
                           _call_node("w", chain[i + 1]["id"]),
                           _node("e", "end")]
            wf["edges"] = _chain("s", "w", "e")
        else:
            wf["nodes"] = [_node("s", "start"), _node("e", "end")]
            wf["edges"] = _chain("s", "e")
        ws.save_workflow(wf, strict=False)

    with pytest.raises(ws.WorkflowError) as e:
        ws.run_workflow(chain[0]["id"])
    assert e.value.code == "WORKFLOW_CALL_DEPTH_EXCEEDED"
    assert "深度" in e.value.message


def test_workflow_call_cycle_inside_loop_subgraph(iso_root):
    a = ws.create_workflow("A")
    b = ws.create_workflow("B")
    body = {"nodes": [_call_node("call_b", b["id"])], "edges": []}
    a["nodes"] = [
        _node("s", "start"),
        _node("l", "loop", loop_type="count", count=1, max_iterations=5, body=body),
        _node("e", "end"),
    ]
    a["edges"] = _chain("s", "l", "e")
    b["nodes"] = [_node("bs", "start"),
                  _call_node("call_a", a["id"]),
                  _node("be", "end")]
    b["edges"] = _chain("bs", "call_a", "be")
    ws.save_workflow(a, strict=False)
    ws.save_workflow(b, strict=False)

    run = _wait_run(ws.run_workflow(a["id"]))
    assert run["status"] == "failed"
    err = run["nodes"]["l"]["error"]
    assert err["code"] == "SUBFLOW_FAILED"
    assert "WORKFLOW_CALL_CYCLE" in err["message"]


def test_workflow_call_inner_failure_propagates(iso_root):
    target = _persist([
        _node("bs", "start"),
        _node("bc", "command", command="exit 1"),
        _node("be", "end"),
    ], _chain("bs", "bc", "be"))
    caller = _persist([
        _node("s", "start"),
        _call_node("wf1", target["id"]),
        _node("e", "end"),
    ], _chain("s", "wf1", "e"))

    run = _wait_run(ws.run_workflow(caller["id"]))
    assert run["status"] == "failed"
    err = run["nodes"]["wf1"]["error"]
    assert err["code"] == "WORKFLOW_CALL_FAILED"
    assert "bc" in err["message"] and "NODE_COMMAND_FAILED" in err["message"]


def test_workflow_call_timeout(iso_root):
    target = _persist([
        _node("bs", "start"),
        _node("bd", "delay", seconds=5),
        _node("be", "end"),
    ], _chain("bs", "bd", "be"))
    caller = _persist([
        _node("s", "start"),
        _call_node("wf1", target["id"], timeout=0.2),
        _node("e", "end"),
    ], _chain("s", "wf1", "e"))

    run = _wait_run(ws.run_workflow(caller["id"]))
    assert run["status"] == "failed"
    assert run["nodes"]["wf1"]["error"]["code"] == "NODE_TIMEOUT"


def test_workflow_call_cancelled(iso_root):
    target = _persist([
        _node("bs", "start"),
        _node("bd", "delay", seconds=5),
        _node("be", "end"),
    ], _chain("bs", "bd", "be"))
    caller = _persist([
        _node("s", "start"),
        _call_node("wf1", target["id"]),
        _node("e", "end"),
    ], _chain("s", "wf1", "e"))

    run_id = ws.run_workflow(caller["id"])
    _wait_node_status(run_id, "wf1", "running")
    ws.cancel_run(run_id)
    run = _wait_run(run_id)
    assert run["status"] == "cancelled"
    assert run["nodes"]["wf1"]["status"] in ("cancelled", "skipped")


def test_workflow_call_no_reachable_end(iso_root):
    target = _persist([_node("bs", "start"), _node("be", "end")], [])
    caller = _persist([
        _node("s", "start"),
        _call_node("wf1", target["id"]),
        _node("e", "end"),
    ], _chain("s", "wf1", "e"))

    run = _wait_run(ws.run_workflow(caller["id"]))
    assert run["status"] == "success"
    out = run["nodes"]["wf1"]["output"]
    assert out["__end_nodes"] == {}
    assert out["__end_node_id"] == ""
    assert "__workflow_id" in out
    assert "answer" not in out


def test_workflow_call_archives_parent_artifacts(iso_root):
    src = iso_root / "artifact.txt"
    src.write_text("payload", encoding="utf-8")
    target = _persist([
        _node("bs", "start"),
        _node("be", "end", return_items=[{"name": "path", "value": str(src)}]),
    ], _chain("bs", "be"))
    caller = _persist([
        _node("s", "start"),
        _call_node("wf1", target["id"]),
        _node("e", "end"),
    ], _chain("s", "wf1", "e"))

    run = _wait_run(ws.run_workflow(caller["id"]))
    assert run["status"] == "success"
    assert run["nodes"]["wf1"]["output"]["path"] == str(src)
    archived = (iso_root / "data" / "runs" / caller["id"] / run["run_id"]
                / "wf1" / "artifact.txt")
    assert archived.is_file() and archived.read_text(encoding="utf-8") == "payload"
    # 子运行（workflow_id 含 ::）不重复归档
    assert [p.name for p in (iso_root / "data" / "runs").iterdir()] == [caller["id"]]


def test_end_node_preserves_native_object_type(iso_root):
    wf = _persist([
        _node("s", "start", variables=[
            {"name": "obj", "type": "object", "value": {"k": [1, 2]}}]),
        _node("e", "end", return_items=[{"name": "data", "value": "${s.obj}"}]),
    ], _chain("s", "e"))

    run = _wait_run(ws.run_workflow(wf["id"]))
    assert run["status"] == "success"
    assert run["nodes"]["e"]["output"]["data"] == {"k": [1, 2]}


def test_resolve_call_value_keeps_literal_string():
    assert ws._resolve_call_value('{"a": 1}', {}) == '{"a": 1}'
    assert ws._resolve_call_value("plain", {}) == "plain"
    assert ws._resolve_call_value("${n.x}", {"n": {"x": 5}}) == 5


def test_validate_workflow_call_skipped_when_check_tools_false(iso_root):
    wf = _wf(
        [_node("s", "start"), _call_node("w", "deadbeefdeadbeef"), _node("e", "end")],
        _chain("s", "w", "e"))
    assert ws.validate_workflow(wf, check_tools=False) == []
    errors = ws.validate_workflow(wf, check_tools=True)
    assert any("目标工作流不存在" in e for e in errors)

def test_validate_agent_node_bound_skips_model(iso_root):
    from bridge import agent_profile_service
    profile = agent_profile_service.create_agent("客服")
    wf = _wf(
        [_node("s", "start"), _node("a", "agent", agent_id=profile["id"], prompt="回答问题"),
         _node("e", "end")],
        _chain("s", "a", "e"))
    assert ws.validate_workflow(wf, check_tools=True) == []


def test_validate_agent_node_missing_binding(iso_root):
    wf = _wf(
        [_node("s", "start"), _node("a", "agent", agent_id="missing", prompt="回答问题"),
         _node("e", "end")],
        _chain("s", "a", "e"))
    errors = ws.validate_workflow(wf, check_tools=True)
    assert any("引用的 Agent 不存在" in e for e in errors)
    # 绑定后不再要求节点自己填模型与接口地址
    assert not any("缺少模型" in e or "缺少接口地址" in e for e in errors)


def test_validate_agent_node_unbound_requires_model(iso_root):
    wf = _wf(
        [_node("s", "start"), _node("a", "agent", prompt="回答问题"),
         _node("e", "end")],
        _chain("s", "a", "e"))
    errors = ws.validate_workflow(wf, check_tools=True)
    assert any("缺少模型" in e for e in errors)
    assert any("缺少接口地址" in e for e in errors)


def test_run_agent_node_inherits_profile(iso_root, monkeypatch):
    import threading
    from bridge import agent_profile_service, agent_service

    profile = agent_profile_service.create_agent("客服")
    captured: dict = {}

    monkeypatch.setattr(agent_profile_service, "resolve", lambda aid: {
        "agent_id": aid,
        "agent_revision": 3,
        "system_prompt": "你是客服",
        "model": "profile-model",
        "base_url": "https://profile.example/v1",
        "api_key": "sk-profile",
        "temperature": 0.2,
        "max_tokens": 1000,
        "max_input_tokens": 2000,
        "reasoning_effort": "",
        "max_steps": 5,
        "timeout": 123.0,
        "tools": ["builtin:read_file"],
        "tool_params": {},
        "knowledge": [],
        "knowledge_bases": [],
        "skills": [],
        "workspace": "",
    })

    def fake_run(data, **kwargs):
        captured["data"] = data
        captured["timeout"] = kwargs.get("timeout")
        return {"content": "ok", "steps": [], "usage": {}, "truncated": False,
                "model": "profile-model", "warnings": []}

    monkeypatch.setattr(agent_service, "run_agent", fake_run)
    run = {"workflow_id": "wf1", "run_id": "r1", "nodes": {"a": {}}}
    node = {"id": "a", "type": "agent"}
    # 绑定但 prompt 为空 → 仍走 run_agent（继承定义配置，保留原行为）
    result = ws._run_agent_node(
        node, {"agent_id": profile["id"], "prompt": ""}, run, 60.0,
        threading.Event())

    assert result["content"] == "ok"
    data = captured["data"]
    assert data["prompt"] == ""
    assert data["system_prompt"] == "你是客服"
    assert data["model"] == "profile-model"
    assert data["tools"] == ["builtin:read_file"]
    assert captured["timeout"] == 123.0
    assert run["nodes"]["a"]["agent_id"] == profile["id"]
    assert run["nodes"]["a"]["agent_revision"] == 3


def test_run_agent_node_bound_nonempty_goes_to_chat(iso_root, monkeypatch):
    import threading
    from bridge import (agent_chat_service, agent_profile_service,
                       agent_service)

    profile = agent_profile_service.create_agent("客服")
    monkeypatch.setattr(agent_profile_service, "resolve", lambda aid: {
        "agent_id": aid, "agent_revision": 3, "model": "profile-model",
        "timeout": 123.0, "tools": [], "system_prompt": "",
    })
    chat_calls: list = []

    def fake_chat(agent_id, message, session_id="", options=None, **kwargs):
        chat_calls.append({
            "agent_id": agent_id, "message": message,
            "session_id": session_id, "options": options})
        return {"reply": "客服回复", "session_id": "main", "model": "profile-model",
                "steps": [], "usage": {"total_tokens": 5}, "truncated": False,
                "warnings": []}

    monkeypatch.setattr(agent_chat_service, "chat", fake_chat)
    # 确保绑定+非空 prompt 不会再走 run_agent
    monkeypatch.setattr(agent_service, "run_agent",
                       lambda *a, **k: (_ for _ in ()).throw(AssertionError("不应走 run_agent")))
    run = {"workflow_id": "wf1", "run_id": "r1", "nodes": {"a": {}}}
    node = {"id": "a", "type": "agent"}
    result = ws._run_agent_node(
        node, {"agent_id": profile["id"], "prompt": "当前浏览器打开的网页是什么网站"},
        run, 60.0, threading.Event())

    assert result["content"] == "客服回复"
    assert result["model"] == "profile-model"
    assert result["usage"] == {"total_tokens": 5}
    assert len(chat_calls) == 1
    assert chat_calls[0]["agent_id"] == profile["id"]
    assert chat_calls[0]["message"] == "当前浏览器打开的网页是什么网站"
    assert chat_calls[0]["session_id"] == ""
    assert chat_calls[0]["options"] == {"mode": "auto"}


def test_run_agent_node_unbound_still_run_agent(iso_root, monkeypatch):
    import threading
    from bridge import agent_chat_service, agent_service

    called = {"chat": 0, "run": 0}

    def fake_chat(agent_id, message, **kwargs):
        called["chat"] += 1
        return {"reply": "x", "session_id": "main", "model": "m", "steps": [],
                "usage": {}, "truncated": False, "warnings": []}

    monkeypatch.setattr(agent_chat_service, "chat", fake_chat)
    monkeypatch.setattr(agent_service, "run_agent",
                        lambda *a, **k: (called.update(run=1),
                                         {"content": "ok", "steps": [], "usage": {},
                                          "truncated": False, "model": "m",
                                          "warnings": []})[1])
    run = {"workflow_id": "wf1", "run_id": "r1", "nodes": {"a": {}}}
    node = {"id": "a", "type": "agent"}
    # 未绑定（无 agent_id）+ 非空 prompt → 仍走 run_agent，不提交到全局 Agent 会话
    result = ws._run_agent_node(
        node, {"prompt": "节点任务"}, run, 60.0, threading.Event())
    assert result["content"] == "ok"
    assert called == {"chat": 0, "run": 1}


# ---- IF 回跳边（do-while 区域重跑） ----

def _if_loopback_wf() -> dict:
    """start → A(delay) → IF；IF true 口回跳 A（回跳边），false 口 → end。"""
    return _wf(
        [_node("s", "start"),
         _node("a", "delay", seconds=0.01),
         _node("f", "if", left="", operator="empty"),
         _node("e", "end")],
        [{"id": "e1", "source": "s", "target": "a"},
         {"id": "e2", "source": "a", "target": "f"},
         {"id": "e3", "source": "f", "target": "a", "sourceHandle": "true"},
         {"id": "e4", "source": "f", "target": "e", "sourceHandle": "false"}])


def test_validate_loopback_legal(iso_root):
    """① 合法 IF 回跳（start→A→IF，IF true→A，IF false→end）validate_workflow 无错。"""
    errors = ws.validate_workflow(_if_loopback_wf())
    assert errors == [], errors


def test_validate_non_if_cycle(iso_root):
    """② 非 IF 源成环 → 仍报「工作流存在环」。"""
    wf = _wf(
        [_node("s", "start"), _node("a"), _node("b"), _node("e", "end")],
        [{"id": "e1", "source": "s", "target": "a"},
         {"id": "e2", "source": "a", "target": "b"},
         {"id": "e3", "source": "b", "target": "a"}])
    errors = ws.validate_workflow(wf)
    assert any("工作流存在环" in e for e in errors), errors


def test_validate_loopback_region_has_loop(iso_root):
    """③ 回跳区域含 loop 容器节点 → 报区域错误。"""
    wf = _wf(
        [_node("s", "start"),
         _node("l", "loop", loop_type="count", count=1, max_iterations=1,
               body={"nodes": [_node("lc", "delay", seconds=0.01)], "edges": []}),
         _node("f", "if", left="", operator="empty"),
         _node("e", "end")],
        [{"id": "e1", "source": "s", "target": "l"},
         {"id": "e2", "source": "l", "target": "f"},
         {"id": "e3", "source": "f", "target": "l", "sourceHandle": "true"},
         {"id": "e4", "source": "f", "target": "e", "sourceHandle": "false"}])
    errors = ws.validate_workflow(wf)
    assert any("内含容器节点" in e for e in errors), errors


def test_validate_loopback_chain_legal(iso_root):
    """同目标串联链（f1→f2 串联、双双回跳 a）→ 校验通过（v2 链规则）。"""
    wf = _wf(
        [_node("s", "start"),
         _node("a", "delay", seconds=0.01),
         _node("f1", "if", left="", operator="empty"),
         _node("f2", "if", left="", operator="empty"),
         _node("e", "end")],
        [{"id": "e1", "source": "s", "target": "a"},
         {"id": "e2", "source": "a", "target": "f1"},
         {"id": "e3", "source": "f1", "target": "a", "sourceHandle": "true"},
         {"id": "e4", "source": "f1", "target": "f2", "sourceHandle": "false"},
         {"id": "e5", "source": "f2", "target": "a", "sourceHandle": "true"},
         {"id": "e6", "source": "f2", "target": "e", "sourceHandle": "false"}])
    errors = ws.validate_workflow(wf)
    assert errors == [], errors


def test_validate_loopback_nested_targets_rejected(iso_root):
    """触发目标不同（f1 跳 a、f2 跳 b，嵌套循环形态）→ 拒绝。"""
    wf = _wf(
        [_node("s", "start"),
         _node("a", "delay", seconds=0.01),
         _node("b", "delay", seconds=0.01),
         _node("f1", "if", left="", operator="empty"),
         _node("f2", "if", left="", operator="empty"),
         _node("e", "end")],
        [{"id": "e1", "source": "s", "target": "a"},
         {"id": "e2", "source": "a", "target": "b"},
         {"id": "e3", "source": "b", "target": "f1"},
         {"id": "e4", "source": "f1", "target": "a", "sourceHandle": "true"},
         {"id": "e5", "source": "f1", "target": "f2", "sourceHandle": "false"},
         {"id": "e6", "source": "f2", "target": "b", "sourceHandle": "true"},
         {"id": "e7", "source": "f2", "target": "e", "sourceHandle": "false"}])
    errors = ws.validate_workflow(wf)
    assert any("嵌套回跳" in e for e in errors), errors


def test_validate_loopback_parallel_ifs_rejected(iso_root):
    """同目标但互不串联（f1、f2 均直连 a，无 IF→IF 前向边）→ 拒绝。"""
    wf = _wf(
        [_node("s", "start"),
         _node("a", "delay", seconds=0.01),
         _node("f1", "if", left="", operator="empty"),
         _node("f2", "if", left="", operator="empty"),
         _node("e", "end")],
        [{"id": "e1", "source": "s", "target": "a"},
         {"id": "e2", "source": "a", "target": "f1"},
         {"id": "e3", "source": "a", "target": "f2"},
         {"id": "e4", "source": "f1", "target": "a", "sourceHandle": "true"},
         {"id": "e5", "source": "f1", "target": "e", "sourceHandle": "false"},
         {"id": "e6", "source": "f2", "target": "a", "sourceHandle": "true"},
         {"id": "e7", "source": "f2", "target": "e", "sourceHandle": "false"}])
    errors = ws.validate_workflow(wf)
    assert any("串联" in e for e in errors), errors


def test_validate_loopback_chain_three_legal(iso_root):
    """三 IF 串联链（数量无关）→ 校验通过。"""
    wf = _wf(
        [_node("s", "start"),
         _node("a", "delay", seconds=0.01),
         _node("f1", "if", left="", operator="empty"),
         _node("f2", "if", left="", operator="empty"),
         _node("f3", "if", left="", operator="empty"),
         _node("e", "end")],
        [{"id": "e1", "source": "s", "target": "a"},
         {"id": "e2", "source": "a", "target": "f1"},
         {"id": "e3", "source": "f1", "target": "a", "sourceHandle": "true"},
         {"id": "e4", "source": "f1", "target": "f2", "sourceHandle": "false"},
         {"id": "e5", "source": "f2", "target": "a", "sourceHandle": "true"},
         {"id": "e6", "source": "f2", "target": "f3", "sourceHandle": "false"},
         {"id": "e7", "source": "f3", "target": "a", "sourceHandle": "true"},
         {"id": "e8", "source": "f3", "target": "e", "sourceHandle": "false"}])
    errors = ws.validate_workflow(wf)
    assert errors == [], errors


def test_validate_loopback_target_if_defensive_rule(iso_root):
    """T 为 IF 的防御规则：目标 IF 因前向边自身成为 L 边拥有者，
    实际最小配置下由「同目标 / 串联」规则先行覆盖（回跳边被判为连接器而非触发边）。
    此处断言现状行为：f0↔f1 互连 → 无边被判触发 → 校验通过（连接器成链合法形态）。"""
    wf = _wf(
        [_node("s", "start"),
         _node("f0", "if", left="", operator="empty"),
         _node("f1", "if", left="", operator="empty"),
         _node("e", "end")],
        [{"id": "e1", "source": "s", "target": "f0"},
         {"id": "e2", "source": "f0", "target": "f1", "sourceHandle": "true"},
         {"id": "e3", "source": "f1", "target": "f0", "sourceHandle": "true"},
         {"id": "e4", "source": "f1", "target": "e", "sourceHandle": "false"}])
    # 无触发边（f0/f1 互为 L 边拥有者，e2/e3 均判为连接器）→ Kahn 不剔边，
    # f0↔f1 互连本身成环 → 仍报「工作流存在环」
    errors = ws.validate_workflow(wf)
    assert any("工作流存在环" in e for e in errors), errors


def test_validate_forward_cycle_no_loopback(iso_root):
    """⑤ 前向边成环（无 IF 回跳）→ 报「工作流存在环」。"""
    wf = _wf(
        [_node("s", "start"), _node("a"), _node("b"), _node("e", "end")],
        [{"id": "e1", "source": "s", "target": "a"},
         {"id": "e2", "source": "a", "target": "b"},
         {"id": "e3", "source": "b", "target": "a"},
         {"id": "e4", "source": "b", "target": "e"}])
    errors = ws.validate_workflow(wf)
    assert any("工作流存在环" in e for e in errors), errors


def _if_node_count(monkeypatch) -> dict:
    """monkeypatch _execute_node，记录每个节点 id 的调用次数，返回可控输出。"""
    call_counts: dict[str, int] = {}
    outputs: dict[str, dict] = {}

    def fake_execute_node(node, data, run, emit=None):
        nid = str(node.get("id") or "")
        ntype = str(node.get("type") or "")
        call_counts[nid] = call_counts.get(nid, 0) + 1
        if ntype == "if":
            out = outputs.get(nid)
            if out is not None:
                branch = out.get("branch", "false")
                run.setdefault("branches", {})[nid] = branch
                return {"result": branch == "true", "branch": branch}
            # 默认按条件实时评估
            op = str(data.get("operator") or "==")
            left = ws._if_operand(data.get("left"), run["variables"])
            right = ws._if_operand(data.get("right"), run["variables"])
            result = ws._compare(left, op, right)
            branch = "true" if result else "false"
            run.setdefault("branches", {})[nid] = branch
            return {"result": result, "branch": branch}
        return {}

    monkeypatch.setattr(ws, "_execute_node", fake_execute_node)
    return {"counts": call_counts, "outputs": outputs}


def test_run_loopback_succeeds_after_retries(iso_root, monkeypatch):
    """① 条件前 2 轮回跳、第 3 轮命中对偶 → 区域节点执行 3 次、run success、
    branches[if]=='false'、日志含「区域重跑第 1/5 轮」「区域重跑第 2/5 轮」。"""
    wf = _persist(
        [_node("s", "start"),
         _node("a", "delay", seconds=0.01),
         _node("f", "if", left="${a}", operator="empty"),
         _node("e", "end")],
        [{"id": "e1", "source": "s", "target": "a"},
         {"id": "e2", "source": "a", "target": "f"},
         {"id": "e3", "source": "f", "target": "a", "sourceHandle": "true"},
         {"id": "e4", "source": "f", "target": "e", "sourceHandle": "false"}])
    # 前 2 次 a 返回 {}（empty → true 分支回跳），第 3 次返回 "x"（非 empty → false 分支）
    state = {"calls": 0}
    counts: dict[str, int] = {}

    def fake_execute_node(node, data, run, emit=None):
        nid = str(node.get("id") or "")
        ntype = str(node.get("type") or "")
        counts[nid] = counts.get(nid, 0) + 1
        if ntype == "if":
            op = str(data.get("operator") or "==")
            left = ws._if_operand(data.get("left"), run["variables"])
            right = ws._if_operand(data.get("right"), run["variables"])
            result = ws._compare(left, op, right)
            branch = "true" if result else "false"
            run.setdefault("branches", {})[nid] = branch
            return {"result": result, "branch": branch}
        if nid == "a":
            state["calls"] += 1
            return "x" if state["calls"] >= 3 else ""
        return {}

    monkeypatch.setattr(ws, "_execute_node", fake_execute_node)
    run = _wait_run(ws.run_workflow(wf["id"]))
    assert run["status"] == "success", (run["status"], run["nodes"])
    assert run["branches"]["f"] == "false", run["branches"]
    f_logs = " | ".join(run["nodes"]["f"]["logs"])
    assert "区域重跑第 1/5 轮" in f_logs, f_logs
    assert "区域重跑第 2/5 轮" in f_logs, f_logs
    # 区域节点 a 执行 3 次（主循环 1 次 + 2 轮回跳各 1 次）
    assert counts.get("a") == 3, counts
    # IF 节点执行 3 次
    assert counts.get("f") == 3, counts


def test_run_loopback_max_retries_exceeded(iso_root, monkeypatch):
    """② 恒真 + max_retries=2 → 强制对偶分支、日志含「已达最大重试 2 次」、
    run success 且「否」下游链路执行。"""
    wf = _persist(
        [_node("s", "start"),
         _node("a", "delay", seconds=0.01),
         _node("f", "if", left="", operator="empty", max_retries=2),
         _node("no", "delay", seconds=0.01),
         _node("e", "end")],
        [{"id": "e1", "source": "s", "target": "a"},
         {"id": "e2", "source": "a", "target": "f"},
         {"id": "e3", "source": "f", "target": "a", "sourceHandle": "true"},
         {"id": "e4", "source": "f", "target": "no", "sourceHandle": "false"},
         {"id": "e5", "source": "no", "target": "e"}])

    counts: dict[str, int] = {}

    def fake_execute_node(node, data, run, emit=None):
        nid = str(node.get("id") or "")
        ntype = str(node.get("type") or "")
        counts[nid] = counts.get(nid, 0) + 1
        if ntype == "if":
            # 条件恒真（empty 检查 "" 恒为空 → true）
            run.setdefault("branches", {})[nid] = "true"
            return {"result": True, "branch": "true"}
        return {}

    monkeypatch.setattr(ws, "_execute_node", fake_execute_node)
    run = _wait_run(ws.run_workflow(wf["id"]))
    assert run["status"] == "success", (run["status"], run["nodes"])
    # 最终 branches 被强制为 "false"（对偶）
    assert run["branches"]["f"] == "false", run["branches"]
    f_logs = " | ".join(run["nodes"]["f"]["logs"])
    assert "已达最大重试 2 次" in f_logs, f_logs
    # 「否」下游节点 no 执行了
    assert run["nodes"]["no"]["status"] == "success", run["nodes"]["no"]
    # IF 执行了 max_retries + 1 = 3 次（主循环 1 + 2 轮回跳）
    assert counts.get("f") == 3, counts


def test_run_loopback_total_cap_exceeded(iso_root, monkeypatch):
    """③ monkeypatch _IF_LOOPBACK_RUN_CAP 为 2 → IF failed（NODE_LOOP_LIMIT）、run failed。"""
    wf = _persist(
        [_node("s", "start"),
         _node("a", "delay", seconds=0.01),
         _node("f", "if", left="", operator="empty"),
         _node("e", "end")],
        [{"id": "e1", "source": "s", "target": "a"},
         {"id": "e2", "source": "a", "target": "f"},
         {"id": "e3", "source": "f", "target": "a", "sourceHandle": "true"},
         {"id": "e4", "source": "f", "target": "e", "sourceHandle": "false"}])

    monkeypatch.setattr(ws, "_IF_LOOPBACK_RUN_CAP", 2)

    def fake_execute_node(node, data, run, emit=None):
        nid = str(node.get("id") or "")
        ntype = str(node.get("type") or "")
        if ntype == "if":
            run.setdefault("branches", {})[nid] = "true"
            return {"result": True, "branch": "true"}
        return {}

    monkeypatch.setattr(ws, "_execute_node", fake_execute_node)
    run = _wait_run(ws.run_workflow(wf["id"]))
    assert run["status"] == "failed", run["status"]
    f_rec = run["nodes"]["f"]
    assert f_rec["status"] == "failed"
    assert f_rec["error"]["code"] == "NODE_LOOP_LIMIT"


def test_run_loopback_cancelled(iso_root, monkeypatch):
    """④ 重跑中 cancel_event 置位 → run cancelled。"""
    wf = _persist(
        [_node("s", "start"),
         _node("a", "delay", seconds=0.01),
         _node("f", "if", left="", operator="empty"),
         _node("e", "end")],
        [{"id": "e1", "source": "s", "target": "a"},
         {"id": "e2", "source": "a", "target": "f"},
         {"id": "e3", "source": "f", "target": "a", "sourceHandle": "true"},
         {"id": "e4", "source": "f", "target": "e", "sourceHandle": "false"}])

    cancelled_once = {"done": False}

    def fake_execute_node(node, data, run, emit=None):
        nid = str(node.get("id") or "")
        ntype = str(node.get("type") or "")
        if ntype == "if":
            if not cancelled_once["done"]:
                # 第一次 IF 执行时置位取消
                cancelled_once["done"] = True
                run["cancel_event"].set()
            run.setdefault("branches", {})[nid] = "true"
            return {"result": True, "branch": "true"}
        return {}

    monkeypatch.setattr(ws, "_execute_node", fake_execute_node)
    run = _wait_run(ws.run_workflow(wf["id"]))
    assert run["status"] == "cancelled", run["status"]


def test_run_loopback_region_failure(iso_root, monkeypatch):
    """⑤ 区域内节点第 2 轮失败（无 error 节点）→ run failed 且不再重跑。"""
    wf = _persist(
        [_node("s", "start"),
         _node("a", "delay", seconds=0.01),
         _node("f", "if", left="${a}", operator="empty"),
         _node("e", "end")],
        [{"id": "e1", "source": "s", "target": "a"},
         {"id": "e2", "source": "a", "target": "f"},
         {"id": "e3", "source": "f", "target": "a", "sourceHandle": "true"},
         {"id": "e4", "source": "f", "target": "e", "sourceHandle": "false"}])

    a_calls = {"n": 0}

    def fake_execute_node(node, data, run, emit=None):
        nid = str(node.get("id") or "")
        ntype = str(node.get("type") or "")
        if ntype == "if":
            # 第一次 IF（主循环）→ true（触发回跳）；区域重跑中 IF → false（结束）
            if a_calls["n"] == 0:
                run.setdefault("branches", {})[nid] = "true"
                return {"result": True, "branch": "true"}
            run.setdefault("branches", {})[nid] = "false"
            return {"result": False, "branch": "false"}
        # 节点 a：第 1 次成功，第 2 次（区域重跑）失败
        a_calls["n"] += 1
        if a_calls["n"] == 2:
            raise ws.WorkflowError("NODE_FAILED", "节点 a 区域重跑失败")
        return {}

    monkeypatch.setattr(ws, "_execute_node", fake_execute_node)
    run = _wait_run(ws.run_workflow(wf["id"]))
    assert run["status"] == "failed", run["status"]
    assert run["nodes"]["a"]["status"] == "failed", run["nodes"]["a"]
    assert run["nodes"]["a"]["error"]["code"] == "NODE_FAILED"


def test_loop_body_cycle_still_rejected(iso_root):
    """⑥ 容器 body（loop 的 data.body）成环仍被拒绝（现状回归）。"""
    body = {
        "nodes": [_node("lc1", "delay", seconds=0.01), _node("lc2", "delay", seconds=0.01)],
        "edges": [
            {"id": "be1", "source": "lc1", "target": "lc2"},
            {"id": "be2", "source": "lc2", "target": "lc1"},
        ],
    }
    wf = _persist(
        [_node("s", "start"),
         _node("l", "loop", loop_type="count", count=1, max_iterations=1, body=body),
         _node("e", "end")],
        _chain("s", "l", "e"))
    run = _wait_run(ws.run_workflow(wf["id"]))
    assert run["status"] == "failed"
    assert run["nodes"]["l"]["error"]["code"] in ("SUBFLOW_FAILED", "WORKFLOW_INVALID")


def test_run_loopback_chain_topo_and_region(iso_root, monkeypatch):
    """双 IF 链：拓扑序 f1 恒在 f2 前（连接器参与 Kahn）；f2 区域重跑含 f1/提取段；
    两轮回跳后条件全满足 → run success。"""
    wf = _persist(
        [_node("s", "start"),
         _node("a", "delay", seconds=0.01),
         _node("f1", "if", left="${a}", operator="empty"),
         _node("f2", "if", left="${a}", operator="contains", right='"y"'),
         _node("e", "end")],
        [{"id": "e1", "source": "s", "target": "a"},
         {"id": "e2", "source": "a", "target": "f1"},
         {"id": "e3", "source": "f1", "target": "a", "sourceHandle": "true"},
         {"id": "e4", "source": "f1", "target": "f2", "sourceHandle": "false"},
         {"id": "e5", "source": "f2", "target": "a", "sourceHandle": "true"},
         {"id": "e6", "source": "f2", "target": "e", "sourceHandle": "false"}])
    state = {"a_calls": 0}
    counts: dict[str, int] = {}

    def fake_execute_node(node, data, run, emit=None):
        nid = str(node.get("id") or "")
        ntype = str(node.get("type") or "")
        counts[nid] = counts.get(nid, 0) + 1
        if ntype == "if":
            # 与真实语义一致：f1 = a 为空则重跳；f2 = a 不含 "y" 则重跳
            if nid == "f1":
                branch = "true" if ws._call_value_empty(run["variables"].get("a")) else "false"
            else:
                v = run["variables"].get("a")
                branch = "true" if ("y" not in str(v)) else "false"
            run.setdefault("branches", {})[nid] = branch
            return {"result": branch == "true", "branch": branch}
        if nid == "a":
            state["a_calls"] += 1
            if state["a_calls"] <= 2:
                return ""
            return "x" if state["a_calls"] == 3 else "xy"
        return {}

    monkeypatch.setattr(ws, "_execute_node", fake_execute_node)
    run = _wait_run(ws.run_workflow(wf["id"]))
    assert run["status"] == "success", (run["status"], run["nodes"])
    assert run["branches"]["f1"] == "false", run["branches"]
    assert run["branches"]["f2"] == "false", run["branches"]
    # 主流程 1 次 + f1 触发区域重跑 2 次 + f2 触发区域重跑 1 次（闭包含 f1）；
    # a 共执行 4 次，f1 共 4 次，f2 共 2 次
    assert counts.get("a") == 4, counts
    assert counts.get("f1") == 4, counts
    assert counts.get("f2") == 2, counts
    f2_logs = " | ".join(run["nodes"]["f2"]["logs"])
    assert "区域重跑第 1/5 轮" in f2_logs, f2_logs


def test_run_loopback_chain_layer_fallback(iso_root, monkeypatch):
    """双 IF 链恒命中 + 各层 max_retries=1 → 每层强制对偶分支、链走「否」出口，run success。"""
    wf = _persist(
        [_node("s", "start"),
         _node("a", "delay", seconds=0.01),
         _node("f1", "if", left="", operator="empty", max_retries=1),
         _node("f2", "if", left="", operator="empty", max_retries=1),
         _node("out", "delay", seconds=0.01),
         _node("e", "end")],
        [{"id": "e1", "source": "s", "target": "a"},
         {"id": "e2", "source": "a", "target": "f1"},
         {"id": "e3", "source": "f1", "target": "a", "sourceHandle": "true"},
         {"id": "e4", "source": "f1", "target": "f2", "sourceHandle": "false"},
         {"id": "e5", "source": "f2", "target": "a", "sourceHandle": "true"},
         {"id": "e6", "source": "f2", "target": "out", "sourceHandle": "false"},
         {"id": "e7", "source": "out", "target": "e"}])
    counts: dict[str, int] = {}

    def fake_execute_node(node, data, run, emit=None):
        nid = str(node.get("id") or "")
        ntype = str(node.get("type") or "")
        counts[nid] = counts.get(nid, 0) + 1
        if ntype == "if":
            # 两 IF 每次评估都命中回跳分支（empty 判 "" 恒真）
            run.setdefault("branches", {})[nid] = "true"
            return {"result": True, "branch": "true"}
        return {}

    monkeypatch.setattr(ws, "_execute_node", fake_execute_node)
    run = _wait_run(ws.run_workflow(wf["id"]))
    assert run["status"] == "success", (run["status"], run["nodes"])
    # 各层用尽重试后强制对偶分支
    assert run["branches"]["f1"] == "false", run["branches"]
    assert run["branches"]["f2"] == "false", run["branches"]
    f1_logs = " | ".join(run["nodes"]["f1"]["logs"])
    f2_logs = " | ".join(run["nodes"]["f2"]["logs"])
    assert "已达最大重试 1 次" in f1_logs, f1_logs
    assert "已达最大重试 1 次" in f2_logs, f2_logs
    # 「否」出口下游执行
    assert run["nodes"]["out"]["status"] == "success", run["nodes"]["out"]


# ---- 工作流调用：浏览器会话归属根画布（内联展开）----
def test_browser_tab_inlines_call_subrun_to_root():
    assert ws._browser_tab({"workflow_id": "A"}) == "wf::A"
    assert ws._browser_tab({
        "workflow_id": "A::call:B",
        "browser_workflow_id": "A",
        "call_stack": ["A", "B"],
    }) == "wf::A"
    assert ws._browser_tab({
        "workflow_id": "A::call:B::call:C",
        "browser_workflow_id": "A",
        "call_stack": ["A", "B", "C"],
    }) == "wf::A"
    # loop/batch/async 子画布不携带 browser_workflow_id，仍用独立会话键
    assert ws._browser_tab({"workflow_id": "A::call:B::loop"}) == "wf::A::call:B::loop"


def _stub_browser(monkeypatch, sessions=None):
    calls = {"ensure": [], "navigate": [], "released": []}
    monkeypatch.setattr(
        ws.browser_automation, "ensure_session",
        lambda tab_id, url="about:blank": (calls["ensure"].append((tab_id, url)),
                                          {"tab_id": tab_id})[1])
    monkeypatch.setattr(
        ws.browser_automation, "navigate",
        lambda tab_id, url, timeout=30, cancel_event=None: (
            calls["navigate"].append((tab_id, url)), {"url": url, "title": "T"})[1])
    from bridge import native_browser
    monkeypatch.setattr(native_browser, "list_sessions",
                        lambda: [{"tab_id": t} for t in (sessions or [])])
    monkeypatch.setattr(native_browser, "release_session",
                        lambda tab_id: calls["released"].append(tab_id))
    return calls


def test_workflow_call_browser_uses_root_tab(iso_root, monkeypatch, win32):
    target = _persist([
        _node("bs", "start"),
        _node("b", "browser_open", url="https://chatgpt.com/", timeout=30),
        _node("be", "end"),
    ], _chain("bs", "b", "be"))
    caller = _persist([
        _node("s", "start"),
        _call_node("wf1", target["id"]),
        _node("e", "end"),
    ], _chain("s", "wf1", "e"))
    root_tab = f"wf::{caller['id']}"
    calls = _stub_browser(monkeypatch, sessions=[root_tab])

    run = _wait_run(ws.run_workflow(caller["id"]))
    assert run["status"] == "success", run["nodes"]
    assert calls["ensure"] and calls["ensure"][0][0] == root_tab
    assert calls["navigate"] and calls["navigate"][0][0] == root_tab
    # 子运行结束不会误释放根会话
    assert calls["released"] == []


def test_workflow_call_nested_browser_uses_root_tab(iso_root, monkeypatch, win32):
    leaf = _persist([
        _node("cs", "start"),
        _node("cb", "browser_open", url="https://chatgpt.com/", timeout=30),
        _node("ce", "end"),
    ], _chain("cs", "cb", "ce"))
    mid = _persist([
        _node("ms", "start"),
        _call_node("mw", leaf["id"]),
        _node("me", "end"),
    ], _chain("ms", "mw", "me"))
    root = _persist([
        _node("rs", "start"),
        _call_node("rw", mid["id"]),
        _node("re", "end"),
    ], _chain("rs", "rw", "re"))
    root_tab = f"wf::{root['id']}"
    calls = _stub_browser(monkeypatch, sessions=[root_tab])

    run = _wait_run(ws.run_workflow(root["id"]))
    assert run["status"] == "success", run["nodes"]
    assert calls["ensure"] and calls["ensure"][0][0] == root_tab
    assert calls["released"] == []


def test_workflow_call_loop_subgraph_keeps_own_tab(iso_root, monkeypatch, win32):
    body = {"nodes": [_node("lb", "browser_open", url="https://x/", timeout=30)], "edges": []}
    target = _persist([
        _node("bs", "start"),
        _node("l", "loop", loop_type="count", count=1, max_iterations=5, body=body),
        _node("be", "end"),
    ], _chain("bs", "l", "be"))
    caller = _persist([
        _node("s", "start"),
        _call_node("wf1", target["id"]),
        _node("e", "end"),
    ], _chain("s", "wf1", "e"))
    loop_tab = f"wf::{caller['id']}::call:{target['id']}::loop"
    calls = _stub_browser(monkeypatch, sessions=[loop_tab, f"wf::{caller['id']}"])

    run = _wait_run(ws.run_workflow(caller["id"]))
    assert run["status"] == "success", run["nodes"]
    assert calls["ensure"] and calls["ensure"][0][0] == loop_tab
    assert calls["released"] == [loop_tab]


def test_reorder_groups_persists(iso_root):
    a = ws.create_group("A")
    b = ws.create_group("B")
    c = ws.create_group("C")
    assert [g["id"] for g in ws.list_groups()] == [a["id"], b["id"], c["id"]]
    reordered = ws.reorder_groups([c["id"], a["id"], b["id"]])
    assert [g["id"] for g in reordered] == [c["id"], a["id"], b["id"]]
    assert [g["id"] for g in ws.list_groups()] == [c["id"], a["id"], b["id"]]
    # 未列出的分组按原相对顺序追加在后
    ws.reorder_groups([b["id"]])
    assert [g["id"] for g in ws.list_groups()] == [b["id"], c["id"], a["id"]]
