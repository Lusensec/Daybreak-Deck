"""tests/test_schedule_service.py：工作流定时执行的 Cron 解析、存储与防重复触发。

运行：python -m pytest tests/test_schedule_service.py -q
"""
from __future__ import annotations

import sys
from datetime import datetime
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from bridge import schedule_service as ss  # noqa: E402
from bridge import workflow_service as ws  # noqa: E402

_REPO_ROOT = Path(__file__).resolve().parent.parent


@pytest.fixture
def iso_root(tmp_path):
    """隔离项目根：data/schedules.json 落在临时目录。"""
    ws.set_root(tmp_path)
    yield tmp_path
    ws.set_root(_REPO_ROOT)


# ---- Cron 解析 ----
def test_star_and_step():
    assert ss.matches("*/30 * * * *", datetime(2026, 12, 5, 10, 0))
    assert ss.matches("*/30 * * * *", datetime(2026, 12, 5, 10, 30))
    assert not ss.matches("*/30 * * * *", datetime(2026, 12, 5, 10, 31))


def test_list_and_range():
    assert ss.matches("0 9,18 * * *", datetime(2026, 12, 5, 9, 0))
    assert ss.matches("0 9,18 * * *", datetime(2026, 12, 5, 18, 0))
    assert not ss.matches("0 9,18 * * *", datetime(2026, 12, 5, 12, 0))
    assert ss.matches("0 9 * * 1-5", datetime(2026, 12, 7, 9, 0))       # 周一
    assert not ss.matches("0 9 * * 1-5", datetime(2026, 12, 6, 9, 0))   # 周日


def test_dow_7_is_sunday():
    sunday = datetime(2026, 12, 6, 12, 0)
    assert ss.matches("0 12 * * 7", sunday)
    assert ss.matches("0 12 * * 0", sunday)
    assert not ss.matches("0 12 * * 7", datetime(2026, 12, 7, 12, 0))


def test_next_runs_cross_year():
    runs = ss.next_runs("0 0 1 1 *", 2, after=datetime(2026, 12, 5, 10, 0))
    assert runs == ["2027-01-01T00:00", "2028-01-01T00:00"]


@pytest.mark.parametrize("expr", [
    "0 9 * *",          # 段数不足
    "60 * * * *",       # 分钟越界
    "* 24 * * *",       # 小时越界
    "* * 0 * *",        # 日期越界
    "* * * 13 *",       # 月份越界
    "* * * * 8",        # 周越界
    "*/0 * * * *",      # 步长为 0
    "a * * * *",        # 非数字
])
def test_invalid_expr(expr):
    with pytest.raises(ss.ScheduleError):
        ss.parse_cron(expr)


# ---- 存储 ----
def test_store_roundtrip(iso_root):
    assert ss.get_schedule("wf1") is None
    saved = ss.save_schedule("wf1", True, "0 9 * * *", {"name": "值班", "n": 3})
    assert saved["enabled"] is True
    assert saved["inputs"] == {"name": "值班", "n": "3"}

    got = ss.get_schedule("wf1")
    assert got is not None and got["cron"] == "0 9 * * *"
    assert len(ss.list_schedules()) == 1
    assert (iso_root / "data" / "schedules.json").is_file()

    ss.delete_schedule("wf1")
    assert ss.get_schedule("wf1") is None
    assert ss.list_schedules() == []


def test_save_rejects_bad_cron(iso_root):
    with pytest.raises(ss.ScheduleError):
        ss.save_schedule("wf1", True, "bad cron")


# ---- 调度触发 ----
def test_tick_triggers_once_per_minute(iso_root, monkeypatch):
    ss.save_schedule("wf1", True, "* * * * *", {"a": "1"})
    calls = []

    def fake_run(wid, emit=None, inputs=None):
        calls.append((wid, inputs))
        return "run-1"

    monkeypatch.setattr(ws, "has_active_run", lambda wid: False)
    monkeypatch.setattr(ss.workflow_service, "run_workflow", fake_run)

    moment = datetime(2026, 12, 5, 10, 0, 5)
    assert ss.tick(now=moment) == ["run-1"]
    assert calls == [("wf1", {"a": "1"})]
    assert ss.get_schedule("wf1")["last_fired_at"].startswith("2026-12-05T10:00:05")

    # 同一分钟再次轮询不重复触发
    assert ss.tick(now=datetime(2026, 12, 5, 10, 0, 40)) == []
    assert len(calls) == 1


def test_tick_skips_when_active_run(iso_root, monkeypatch):
    ss.save_schedule("wf1", True, "* * * * *")
    called = []
    monkeypatch.setattr(ws, "has_active_run", lambda wid: True)
    monkeypatch.setattr(ss.workflow_service, "run_workflow",
                        lambda *a, **kw: called.append(1) or "x")

    assert ss.tick(now=datetime(2026, 12, 5, 10, 0, 0)) == []
    assert called == []
    entry = ss.get_schedule("wf1")
    assert "跳过" in entry["last_error"]
    assert entry["last_fired_at"]


def test_tick_records_run_error(iso_root, monkeypatch):
    ss.save_schedule("wf1", True, "* * * * *")
    monkeypatch.setattr(ws, "has_active_run", lambda wid: False)

    def boom(*_a, **_kw):
        raise ws.WorkflowError("WORKFLOW_INVALID", "缺少开始节点")

    monkeypatch.setattr(ss.workflow_service, "run_workflow", boom)

    assert ss.tick(now=datetime(2026, 12, 5, 10, 0, 0)) == []
    entry = ss.get_schedule("wf1")
    assert "WORKFLOW_INVALID" in entry["last_error"]
    assert entry["last_fired_at"]


def test_tick_ignores_disabled(iso_root, monkeypatch):
    ss.save_schedule("wf1", False, "* * * * *")
    called = []
    monkeypatch.setattr(ss.workflow_service, "run_workflow",
                        lambda *a, **kw: called.append(1) or "x")
    assert ss.tick(now=datetime(2026, 12, 5, 10, 0, 0)) == []
    assert called == []
    assert ss.get_schedule("wf1")["last_fired_at"] == ""
