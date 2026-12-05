"""tests/test_plugin_service.py：本地插件导入、清单校验与 Python/HTTP 执行。"""
from __future__ import annotations

import json
import sys
import threading
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from bridge import plugin_service as ps  # noqa: E402
from bridge import workflow_service as ws  # noqa: E402

_REPO_ROOT = Path(__file__).resolve().parent.parent

PY_ENTRY = """import json, sys
req = json.load(sys.stdin)
print(json.dumps({"echo": req.get("inputs", {}).get("text", ""), "tool": req.get("tool", "")},
                 ensure_ascii=False))
"""


@pytest.fixture
def iso_root(tmp_path):
    ws.set_root(tmp_path)
    yield tmp_path
    ws.set_root(_REPO_ROOT)


def _python_manifest(pid="echo-plugin") -> dict:
    return {
        "schema_version": 1,
        "id": pid,
        "name": "回声插件",
        "version": "1.0.0",
        "description": "测试用 Python 插件",
        "author": "tester",
        "category": "测试",
        "runtime": "python",
        "python": {"entry": "main.py"},
        "tools": [{
            "name": "echo",
            "label": "回声",
            "description": "原样返回文本",
            "inputs": [{"name": "text", "label": "文本", "type": "string", "required": True}],
            "outputs": [
                {"name": "echo", "label": "回声", "type": "string"},
                {"name": "tool", "label": "工具", "type": "string"},
            ],
        }],
    }


def _write_python_plugin(base: Path, pid="echo-plugin") -> Path:
    base.mkdir(parents=True, exist_ok=True)
    (base / "plugin.json").write_text(
        json.dumps(_python_manifest(pid), ensure_ascii=False), encoding="utf-8")
    (base / "main.py").write_text(PY_ENTRY, encoding="utf-8")
    return base


def test_folder_import_and_run(iso_root):
    src = _write_python_plugin(iso_root / "src-plugin")
    result = ps.import_plugin(src)
    assert result["plugin"]["id"] == "echo-plugin"

    listed = ps.list_plugins()
    assert listed[0]["id"] == "echo-plugin"
    assert listed[0]["tools"][0]["name"] == "echo"

    out = ps.run_plugin("echo-plugin", "echo", {"text": "你好"})
    assert out == {"echo": "你好", "tool": "echo"}


def test_defaults_applied_to_plugin_and_nodes(iso_root):
    """默认参数补齐空缺输入，显式值优先，并随插件列表返回。"""
    src = _write_python_plugin(iso_root / "src-plugin")
    ps.import_plugin(src)

    saved = ps.save_defaults("echo-plugin", {
        "echo": {"text": "默认文本", "unknown": "丢弃"},
    })
    assert saved == {"echo": {"text": "默认文本"}}
    assert ps.list_plugins()[0]["defaults"]["echo"]["text"] == "默认文本"
    assert (iso_root / "data" / "plugin-config.json").is_file()

    assert ps.run_plugin("echo-plugin", "echo", {})["echo"] == "默认文本"
    assert ps.run_plugin("echo-plugin", "echo", {"text": "显式"})["echo"] == "显式"

    ps.save_defaults("echo-plugin", {})
    assert ps.get_defaults("echo-plugin") == {}
    with pytest.raises(ps.PluginError) as exc:
        ps.run_plugin("echo-plugin", "echo", {})
    assert exc.value.code == "PLUGIN_INPUT_REQUIRED"

    ps.save_defaults("echo-plugin", {"echo": {"text": "再存"}})
    ps.delete_plugin("echo-plugin")  # 插件删除后默认配置一并清理
    raw = json.loads((iso_root / "data" / "plugin-config.json").read_text(encoding="utf-8"))
    assert "echo-plugin" not in raw


def test_zip_import_with_top_level_folder(iso_root):
    plugin_dir = _write_python_plugin(iso_root / "pack" / "echo-plugin")
    zip_path = iso_root / "echo.zip"
    with zipfile.ZipFile(zip_path, "w") as zf:
        for p in plugin_dir.rglob("*"):
            if p.is_file():
                zf.write(p, p.relative_to(iso_root / "pack").as_posix())

    result = ps.import_plugin(zip_path)
    assert result["plugin"]["name"] == "回声插件"
    assert ps.run_plugin("echo-plugin", "echo", {"text": "zip"})["echo"] == "zip"


def test_zip_slip_rejected(iso_root):
    zip_path = iso_root / "evil.zip"
    with zipfile.ZipFile(zip_path, "w") as zf:
        zf.writestr("../evil.txt", "x")
    with pytest.raises(ps.PluginError) as e:
        ps.import_plugin(zip_path)
    assert e.value.code == "PLUGIN_IMPORT_FAILED"


def test_invalid_manifest_rejected(iso_root):
    src = iso_root / "bad-plugin"
    src.mkdir()
    bad = _python_manifest()
    bad["tools"] = []
    (src / "plugin.json").write_text(json.dumps(bad), encoding="utf-8")
    with pytest.raises(ps.PluginError) as e:
        ps.import_plugin(src)
    assert e.value.code == "PLUGIN_INVALID"


def test_template_zip_contains_skill_and_imports(iso_root):
    path = iso_root / "template.zip"
    path.write_bytes(ps.template_zip_bytes())
    prefix = "daybreak-deck-plugin/"
    with zipfile.ZipFile(path) as zf:
        names = set(zf.namelist())
        skill = zf.read(prefix + "SKILL.md").decode("utf-8")
    assert {prefix + n for n in
            ("SKILL.md", "plugin.json", "main.py", "README.md", "selftest.py")} <= names
    assert skill.startswith("---\nname: daybreak-deck-plugin\n")
    # zip 内单层目录可被插件导入器识别
    ps.import_plugin(path)
    assert ps.run_plugin("example-plugin", "echo", {"text": "模板"})["echo"] == "模板"


def test_http_plugin_run(iso_root):
    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):  # noqa: N802
            query = parse_qs(urlparse(self.path).query)
            body = json.dumps({"q": (query.get("q") or [""])[0]}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *_args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        port = server.server_address[1]
        src = iso_root / "http-plugin"
        src.mkdir()
        manifest = {
            "schema_version": 1,
            "id": "http-plugin",
            "name": "HTTP 插件",
            "runtime": "http",
            "http": {"base_url": f"http://127.0.0.1:{port}"},
            "tools": [{
                "name": "query",
                "inputs": [{"name": "q", "type": "string", "required": True}],
                "outputs": [{"name": "q", "type": "string"}],
                "http": {"method": "GET", "path": "/api", "query": {"q": "${inputs.q}"}},
            }],
        }
        (src / "plugin.json").write_text(json.dumps(manifest), encoding="utf-8")
        ps.import_plugin(src)
        assert ps.run_plugin("http-plugin", "query", {"q": "hello"}) == {"q": "hello"}
    finally:
        server.shutdown()
        server.server_close()


def test_workflow_validate_and_execute_plugin_node(iso_root):
    _write_python_plugin(iso_root / "src-plugin")
    ps.import_plugin(iso_root / "src-plugin")
    wf = {
        "version": 1,
        "id": "wfplugin001",
        "name": "插件测试",
        "nodes": [
            {"id": "s", "type": "start", "x": 0, "y": 0, "data": {"variables": []}},
            {"id": "p", "type": "plugin", "x": 0, "y": 0, "data": {
                "plugin_id": "echo-plugin", "tool": "echo", "inputs": {"text": "hi"}}},
            {"id": "e", "type": "end", "x": 0, "y": 0, "data": {
                "return_mode": "vars", "return_items": []}},
        ],
        "edges": [
            {"id": "e1", "source": "s", "target": "p"},
            {"id": "e2", "source": "p", "target": "e"},
        ],
    }
    assert ws.validate_workflow(wf, check_tools=True) == []

    bad = json.loads(json.dumps(wf))
    bad["nodes"][1]["data"]["tool"] = "missing"
    errors = ws.validate_workflow(bad, check_tools=True)
    assert any("引用失效" in e for e in errors)

    run = {"cancel_event": threading.Event()}
    out = ws._execute_node(
        {"id": "p", "type": "plugin"},
        {"plugin_id": "echo-plugin", "tool": "echo", "inputs": {"text": "直接调用"}},
        run)
    assert out["echo"] == "直接调用"


def test_workflow_validate_skips_unreachable_plugin(iso_root):
    """未接入开始节点的插件不会执行，缺少必填输入不应阻断运行。"""
    _write_python_plugin(iso_root / "src-plugin")
    ps.import_plugin(iso_root / "src-plugin")
    wf = {
        "version": 1,
        "id": "wfplugin002",
        "name": "孤立插件",
        "nodes": [
            {"id": "s", "type": "start", "x": 0, "y": 0, "data": {"variables": []}},
            {"id": "p", "type": "plugin", "x": 0, "y": 0, "data": {
                "plugin_id": "echo-plugin", "tool": "echo", "inputs": {}}},
            {"id": "e", "type": "end", "x": 0, "y": 0, "data": {
                "return_mode": "vars", "return_items": []}},
        ],
        "edges": [],
    }
    assert ws.validate_workflow(wf, check_tools=True) == []

    # 接入主流程后，必填输入缺失必须被拦截
    wf["edges"] = [
        {"id": "e1", "source": "s", "target": "p"},
        {"id": "e2", "source": "p", "target": "e"},
    ]
    assert any("缺少必填输入" in e for e in ws.validate_workflow(wf, check_tools=True))
