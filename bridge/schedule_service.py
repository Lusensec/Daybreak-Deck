"""工作流定时执行 service：Cron 解析 + data/schedules.json 存储 + 应用内调度线程。

范围约定（MVP）：
  - 只在应用进程存活期间调度；应用退出后不会执行（不做系统任务计划/后台常驻）。
  - 标准 5 段 Cron：分 时 日 月 周（周：0 或 7 = 周日，1 = 周一 ... 6 = 周六）。
  - 支持 *、*/n、a-b、a-b/n、逗号列表；日与周同时限定时按经典 Cron 语义取「或」。
  - 同一分钟只触发一次；到点时若该工作流已有运行，本次跳过。
  - 错过的时间点不补跑；调度线程每 10 秒轮询一次。
  - 时区统一使用本机本地时间（不引入 zoneinfo/tzdata 依赖）。

存储结构（data/schedules.json）：
  {
    "<workflow_id>": {
      "enabled": true,
      "cron": "0 9 * * *",
      "inputs": {"变量名": "值"},
      "last_fired_at": "2026-12-05T09:00:03",
      "last_error": "",
      "last_run_id": "<uuid>",
      "updated_at": "2026-12-05T08:00:00"
    }
  }
  写入走 tempfile.mkstemp + os.replace（与 workflow_service 的原子写约定一致）。
"""
from __future__ import annotations

import json
import os
import re
import tempfile
import threading
from datetime import datetime, timedelta
from pathlib import Path

from . import workflow_service

_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")


class ScheduleError(Exception):
    def __init__(self, code: str, message: str = ""):
        self.code = code
        self.message = message
        super().__init__(f"{code}: {message}")


# ============================ Cron 解析 ============================

_CRON_FIELDS = (
    ("分钟", 0, 59),
    ("小时", 0, 23),
    ("日", 1, 31),
    ("月", 1, 12),
    ("周", 0, 7),
)

# 任意日期组合的兜底搜索上限：闰年 2/29 最远 4 年出现一次
_SEARCH_DAYS = 366 * 4 + 2


class _CronSpec:
    __slots__ = ("minutes", "hours", "doms", "months", "dows", "dom_any", "dow_any")

    def __init__(self, minutes, hours, doms, months, dows, dom_any, dow_any):
        self.minutes = minutes
        self.hours = hours
        self.doms = doms
        self.months = months
        self.dows = dows
        self.dom_any = dom_any
        self.dow_any = dow_any


def _parse_field(text: str, lo: int, hi: int, label: str) -> set:
    """解析单段：*、*/n、a、a-b、a-b/n、逗号组合。"""
    text = text.strip()
    if not text:
        raise ScheduleError("SCHEDULE_INVALID", f"Cron {label}段不能为空")
    values: set = set()
    for part in text.split(","):
        part = part.strip()
        if not part:
            raise ScheduleError("SCHEDULE_INVALID", f"Cron {label}段存在空项")
        step = 1
        if "/" in part:
            base, step_text = part.split("/", 1)
            if not step_text.isdigit() or int(step_text) <= 0:
                raise ScheduleError("SCHEDULE_INVALID", f"Cron {label}段步长非法：{part}")
            step = int(step_text)
        else:
            base = part
        if base == "*":
            start, end = lo, hi
        elif "-" in base:
            a, b = base.split("-", 1)
            if not (a.isdigit() and b.isdigit()):
                raise ScheduleError("SCHEDULE_INVALID", f"Cron {label}段范围非法：{part}")
            start, end = int(a), int(b)
        else:
            if not base.isdigit():
                raise ScheduleError("SCHEDULE_INVALID", f"Cron {label}段含非法字符：{part}")
            start = end = int(base)
        if start < lo or end > hi or start > end:
            raise ScheduleError(
                "SCHEDULE_INVALID", f"Cron {label}段超出范围（{lo}-{hi}）：{part}")
        values.update(range(start, end + 1, step))
    return values


def parse_cron(expr: str) -> _CronSpec:
    """解析 5 段 Cron 表达式（分 时 日 月 周），非法时抛 ScheduleError。"""
    raw = str(expr or "").strip()
    if not raw:
        raise ScheduleError("SCHEDULE_INVALID", "Cron 表达式不能为空")
    parts = raw.split()
    if len(parts) != 5:
        raise ScheduleError("SCHEDULE_INVALID", "Cron 表达式需为 5 段：分 时 日 月 周")
    sets = []
    anys = []
    for text, (label, lo, hi) in zip(parts, _CRON_FIELDS):
        sets.append(_parse_field(text, lo, hi, label))
        anys.append(text.strip() == "*")
    minutes, hours, doms, months, dows_raw = sets
    dows = {v % 7 for v in dows_raw}
    return _CronSpec(minutes, hours, doms, months, dows, anys[2], anys[4])


def _matches(spec: _CronSpec, dt: datetime) -> bool:
    if dt.minute not in spec.minutes:
        return False
    if dt.hour not in spec.hours:
        return False
    if dt.month not in spec.months:
        return False
    dom_ok = dt.day in spec.doms
    dow_ok = ((dt.weekday() + 1) % 7) in spec.dows  # Python 周一=0 → Cron 周日=0
    if spec.dom_any and spec.dow_any:
        return True
    if spec.dom_any:
        return dow_ok
    if spec.dow_any:
        return dom_ok
    return dom_ok or dow_ok


def matches(expr: str, dt: datetime) -> bool:
    """判断某个时间点（精确到分钟）是否命中 Cron。"""
    return _matches(parse_cron(expr), dt)


def next_runs(expr: str, count: int = 5, after: datetime | None = None) -> list:
    """返回未来 count 次触发时间（本地时间 ISO 字符串，精确到分钟）。"""
    spec = parse_cron(expr)
    try:
        n = max(1, min(50, int(count)))
    except (TypeError, ValueError):
        n = 5
    base = after or datetime.now()
    cur = base.replace(second=0, microsecond=0) + timedelta(minutes=1)
    limit = cur + timedelta(days=_SEARCH_DAYS)
    out: list = []
    while len(out) < n and cur <= limit:
        if _matches(spec, cur):
            out.append(cur.isoformat(timespec="minutes"))
        cur += timedelta(minutes=1)
    return out


# ============================ 存储 ============================

_store_lock = threading.RLock()


def _now_iso() -> str:
    return datetime.now().isoformat(timespec="seconds")


def _check_id(wid) -> str:
    s = str(wid or "").strip()
    if not _ID_RE.match(s):
        raise ScheduleError("WORKFLOW_BAD_ID", f"非法工作流 ID：{wid!r}")
    return s


def store_path() -> Path:
    """定时配置：<项目根>/data/schedules.json（与工作流同属 data 目录）。"""
    return workflow_service.project_root() / "data" / "schedules.json"


def _atomic_write_json(path: Path, obj) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), prefix=".sched_")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(obj, f, ensure_ascii=False, indent=2)
        os.replace(tmp, path)
    except Exception:
        if os.path.exists(tmp):
            os.remove(tmp)
        raise


def _normalize_entry(raw: dict) -> dict:
    inputs = raw.get("inputs")
    clean_inputs = {}
    if isinstance(inputs, dict):
        for k, v in inputs.items():
            key = str(k)
            if key:
                clean_inputs[key] = "" if v is None else str(v)
    return {
        "enabled": bool(raw.get("enabled", False)),
        "cron": str(raw.get("cron") or ""),
        "inputs": clean_inputs,
        "last_fired_at": str(raw.get("last_fired_at") or ""),
        "last_error": str(raw.get("last_error") or ""),
        "last_run_id": str(raw.get("last_run_id") or ""),
        "updated_at": str(raw.get("updated_at") or ""),
    }


def _read_all() -> dict:
    p = store_path()
    if not p.is_file():
        return {}
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {}
    if not isinstance(data, dict):
        return {}
    out = {}
    for wid, entry in data.items():
        if isinstance(wid, str) and _ID_RE.match(wid) and isinstance(entry, dict):
            out[wid] = _normalize_entry(entry)
    return out


def _write_all(data: dict) -> None:
    _atomic_write_json(store_path(), data)


def get_schedule(wid) -> dict | None:
    """读取某工作流的定时配置；不存在返回 None。"""
    key = _check_id(wid)
    with _store_lock:
        entry = _read_all().get(key)
    if entry is None:
        return None
    return {**entry, "workflow_id": key}


def list_schedules() -> list:
    """全部定时配置（按更新时间倒序）。"""
    with _store_lock:
        data = _read_all()
    out = [{**entry, "workflow_id": wid} for wid, entry in data.items()]
    out.sort(key=lambda x: x["updated_at"], reverse=True)
    return out


def save_schedule(wid, enabled: bool = False, cron: str = "", inputs=None) -> dict:
    """保存定时配置（Cron 非法直接拒绝）。"""
    key = _check_id(wid)
    expr = str(cron or "").strip()
    parse_cron(expr)  # 校验；不合法抛 ScheduleError
    clean_inputs = {}
    if isinstance(inputs, dict):
        for k, v in inputs.items():
            name = str(k)
            if name:
                clean_inputs[name] = "" if v is None else str(v)
    with _store_lock:
        data = _read_all()
        prev = data.get(key) or {}
        entry = {
            "enabled": bool(enabled),
            "cron": expr,
            "inputs": clean_inputs,
            "last_fired_at": str(prev.get("last_fired_at") or ""),
            "last_error": str(prev.get("last_error") or ""),
            "last_run_id": str(prev.get("last_run_id") or ""),
            "updated_at": _now_iso(),
        }
        data[key] = entry
        _write_all(data)
    return {**entry, "workflow_id": key}


def delete_schedule(wid) -> dict:
    """删除定时配置（不存在视为成功）。"""
    key = _check_id(wid)
    with _store_lock:
        data = _read_all()
        if key in data:
            data.pop(key)
            _write_all(data)
    return {"ok": True}


def preview(cron: str, count: int = 5, after: datetime | None = None) -> list:
    """预览未来触发时间；Cron 非法抛 ScheduleError。"""
    return next_runs(cron, count, after)


def run_now(wid, emit=None, inputs=None) -> str:
    """立即运行一次（不影响定时状态），返回 run_id。"""
    key = _check_id(wid)
    try:
        return workflow_service.run_workflow(key, emit=emit, inputs=inputs)
    except workflow_service.WorkflowError as e:
        raise ScheduleError(e.code, e.message)


# ============================ 调度线程 ============================

_scheduler_thread: threading.Thread | None = None
_scheduler_emit = None
_stop_event = threading.Event()


def _minute_key(dt: datetime) -> str:
    return dt.strftime("%Y%m%d%H%M")


def _parse_local(iso: str) -> datetime | None:
    if not iso:
        return None
    try:
        return datetime.fromisoformat(iso)
    except ValueError:
        return None


def tick(now: datetime | None = None, emit=None) -> list:
    """单次轮询：命中且未在同一分钟触发过的定时任务 → 启动运行。

    返回本轮成功启动的 run_id 列表（测试可直接传入固定 now）。
    """
    moment = now or datetime.now()
    trigger_ids: list = []
    with _store_lock:
        data = _read_all()
        if not data:
            return []
        changed = False
        for wid, entry in data.items():
            if not entry.get("enabled"):
                continue
            try:
                hit = matches(entry.get("cron") or "", moment)
            except ScheduleError as e:
                entry["last_error"] = e.message
                entry["updated_at"] = _now_iso()
                changed = True
                continue
            if not hit:
                continue
            prev = _parse_local(entry.get("last_fired_at") or "")
            if prev is not None and _minute_key(prev) == _minute_key(moment):
                continue  # 同一分钟只触发一次
            fired_at = moment.isoformat(timespec="seconds")
            entry["last_fired_at"] = fired_at
            entry["updated_at"] = fired_at
            changed = True
            if workflow_service.has_active_run(wid):
                entry["last_error"] = "上次运行尚未结束，本次已跳过"
                continue
            inputs = entry.get("inputs") or None
            try:
                run_id = workflow_service.run_workflow(wid, emit=emit, inputs=inputs)
            except workflow_service.WorkflowError as e:
                entry["last_error"] = f"{e.code}: {e.message}"
            except Exception as e:  # 单条配置异常不影响其它定时任务
                entry["last_error"] = f"{type(e).__name__}: {e}"
            else:
                entry["last_error"] = ""
                entry["last_run_id"] = run_id
                trigger_ids.append(run_id)
        if changed:
            _write_all(data)
    return trigger_ids


def _run_loop(interval: float) -> None:
    while not _stop_event.wait(max(1.0, interval)):
        try:
            tick(emit=_scheduler_emit)
        except Exception as e:  # 调度线程不能因单次异常退出
            print(f"[schedule] 轮询异常：{type(e).__name__}: {e}")


def start_scheduler(emit=None, interval: float = 10.0) -> None:
    """启动应用内调度线程（daemon；重复调用无副作用）。"""
    global _scheduler_thread, _scheduler_emit
    if _scheduler_thread is not None and _scheduler_thread.is_alive():
        return
    _stop_event.clear()
    _scheduler_emit = emit
    _scheduler_thread = threading.Thread(
        target=_run_loop, args=(interval,), name="workflow-scheduler", daemon=True)
    _scheduler_thread.start()


def stop_scheduler() -> None:
    """停止调度线程（应用退出时进程结束即可，无需显式调用）。"""
    _stop_event.set()


def is_scheduler_running() -> bool:
    return _scheduler_thread is not None and _scheduler_thread.is_alive()
