"""Gitee 备份 service：把关键配置/数据文件同步到 Gitee 私有仓库（定时 + 手动触发）。

设计对齐 settings_service / schedule_service：
  - 相对项目根（frozen → exe 旁；开发 → 仓库根）
  - 原子写（tempfile.mkstemp + os.replace），config/backup.json 缺失/损坏 → 默认值（不抛）
  - Cron 复用 schedule_service.parse_cron / matches（5 段标准 Cron）
  - Gitee API 用标准库 urllib.request，Authorization: token {token}

备份目标路径前缀固定为 backups/daybreak-deck/，与本地相对路径一一对应。
"""
from __future__ import annotations

import base64
import collections
import json
import os
import re
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime
from pathlib import Path
from typing import Any, Dict

if getattr(sys, "frozen", False):
    _PROJECT_ROOT = Path(sys.executable).resolve().parent
else:
    _PROJECT_ROOT = Path(__file__).resolve().parent.parent

_BACKUP_CONFIG_PATH = _PROJECT_ROOT / "config" / "backup.json"
_BACKUP_PREFIX = "backups/daybreak-deck/"

from . import schedule_service

# ============================ 配置 ============================

_DEFAULTS: Dict[str, Any] = {
    "enabled": False,
    "gitee_url": "",       # https://gitee.com/{owner}/{repo}
    "token": "",
    "cron": "",            # 5 段 cron，空 = 不定时
    "scope": ["workflows", "agents", "knowledge", "mcp_servers"],  # 默认不含敏感项
    "include_secrets": False,
    "last_backup_at": "",  # ISO 时间戳
    "last_backup_status": "",  # "ok" | "error" | ""
    "last_error": "",
}

_SCOPES = ("workflows", "agents", "knowledge", "mcp_servers", "llm", "secrets")


def load_config() -> dict:
    """读 config/backup.json，缺失/损坏 → _DEFAULTS 副本。"""
    try:
        raw = json.loads(_BACKUP_CONFIG_PATH.read_text(encoding="utf-8"))
        if not isinstance(raw, dict):
            raise ValueError("backup config 需为对象")
    except (FileNotFoundError, json.JSONDecodeError, ValueError, OSError):
        return dict(_DEFAULTS)
    cfg = dict(_DEFAULTS)
    cfg.update(raw)
    return cfg


def _atomic_write(path: Path, obj) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), prefix=".backup_")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(obj, f, ensure_ascii=False, indent=4)
        os.replace(tmp, path)
    except Exception:
        if os.path.exists(tmp):
            os.remove(tmp)
        raise


def save_config(cfg: dict) -> dict:
    """校验 cron（非空时 parse_cron）并原子写盘，返回保存后的完整配置。"""
    if not isinstance(cfg, dict):
        raise schedule_service.ScheduleError("BACKUP_INVALID", "配置需为对象")
    clean = dict(_DEFAULTS)
    clean.update(cfg)
    clean["enabled"] = bool(clean.get("enabled", False))
    clean["gitee_url"] = str(clean.get("gitee_url") or "").strip()
    clean["token"] = str(clean.get("token") or "").strip()
    cron = str(clean.get("cron") or "").strip()
    if cron:
        schedule_service.parse_cron(cron)  # 非法 Cron 直接抛 ScheduleError
    clean["cron"] = cron
    scope = clean.get("scope")
    if not isinstance(scope, list) or not scope:
        scope = list(_DEFAULTS["scope"])
    clean["scope"] = [s for s in scope if s in _SCOPES] or list(_DEFAULTS["scope"])
    clean["include_secrets"] = bool(clean.get("include_secrets", False))
    for key in ("last_backup_at", "last_backup_status", "last_error"):
        clean[key] = str(clean.get(key) or "")
    _atomic_write(_BACKUP_CONFIG_PATH, clean)
    return clean


# ============================ Gitee URL 解析 ============================

_REPO_URL_RE = re.compile(
    r"^https?://gitee\.com/([A-Za-z0-9_\-]+)/([A-Za-z0-9_.\-]+?)(?:/\.git)?/?$"
)


def parse_repo_url(url: str) -> dict:
    """→ {"ok": True, "owner": "x", "repo": "y"} 或 {"ok": False, "error": "..."}"""
    m = _REPO_URL_RE.match(str(url or "").strip())
    if not m:
        return {"ok": False, "error": "仓库 URL 格式错误（应为 https://gitee.com/{owner}/{repo}）"}
    return {"ok": True, "owner": m.group(1), "repo": m.group(2)}


# ============================ Gitee HTTP ============================

_GITEE_API = "https://gitee.com/api/v5"


def _gitee_headers(token: str, content_type: bool = False) -> dict:
    headers = {"Authorization": f"token {token}"}
    if content_type:
        headers["Content-Type"] = "application/json"
    return headers


def _read_http_error(e: urllib.error.HTTPError) -> tuple[int, dict]:
    """HTTPError → (status_code, 尽力解析的 JSON body)。"""
    try:
        body = json.loads(e.read().decode("utf-8", errors="replace"))
        if not isinstance(body, dict):
            body = {"message": str(body)}
    except Exception:
        body = {"message": str(e)}
    return e.code, body


def _parse_contents(resp: Any) -> "tuple[str, Any]":
    """归一化 Gitee contents 接口的 **200 响应体**。

    Gitee contents API 的语义与直觉相反：
      - 单个文件 → dict（含 sha/content）
      - 目录     → list（元素为 dict；即使目录里只有文件，也仍是 list）
      - **路径不存在 → 200 + []（空数组），而不是 404**；404 仅在 ref 非法等情况下出现
    因此 200 的响应体类型不固定（dict 或 list），调用方必须先归一化再取字段，
    不能直接对响应体调 `.get()`（list 会抛 'list' object has no attribute 'get'）。

    返回 (kind, payload)：kind ∈ {"file","dir","none","bad"}；payload 为文件对象 dict
    （kind=="file" 时，sha/content 从它取），其余情况为 None。
    """
    if isinstance(resp, dict):
        return "file", resp
    if isinstance(resp, list):
        # 对"具体文件路径"的查询而言，非空 list 即目录；空 list 即路径不存在
        return ("dir", None) if resp else ("none", None)
    return "bad", None


def _gitee_get(path: str, token: str, owner: str, repo: str) -> tuple[int, Any]:
    """GET https://gitee.com/api/v5/... 返回 (status_code, 响应体)。

    401/403/404 不抛异常，返回状态码供调用方判断；网络不可达返回 (0, {"error": ...})。
    响应体类型随接口语义变化（dict / list），调用方需用 _parse_contents 归一化。"""
    url = f"{_GITEE_API}{path}"
    req = urllib.request.Request(url, headers=_gitee_headers(token))
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8", errors="replace"))
    except urllib.error.HTTPError as e:
        return _read_http_error(e)
    except Exception as e:  # URLError / 超时 / 解析失败 → 网络层错误
        return 0, {"error": f"{type(e).__name__}: {e}"}


def _gitee_put_content(owner: str, repo: str, path: str,
                       base64_content: str, commit_msg: str,
                       token: str, sha: str = "") -> tuple[int, Any]:
    """PUT /repos/{owner}/{repo}/contents/{path}

    sha 非空 → 更新；sha 为空 → 创建。返回 (status, 响应体)；响应体正常为 dict。"""
    url = f"{_GITEE_API}/repos/{owner}/{repo}/contents/{path.lstrip('/')}"
    body: Dict[str, Any] = {
        "message": commit_msg,
        "content": base64_content,
        "branch": "master",
    }
    if sha:
        body["sha"] = sha
    data = json.dumps(body).encode("utf-8")
    req = urllib.request.Request(
        url, data=data, headers=_gitee_headers(token, content_type=True), method="PUT")
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8", errors="replace"))
    except urllib.error.HTTPError as e:
        return _read_http_error(e)
    except Exception as e:
        return 0, {"error": f"{type(e).__name__}: {e}"}


# ============================ 连接测试 ============================

def test_connection(url: str, token: str) -> dict:
    """→ {"ok": bool, "message": str}

    注意：url/token 必须先去首尾空白——用户常从密码管理器/网页复制，末尾会带换行或空格，
    Gitee 会把带空白的 token 当成「不存在」直接回 401（与 save_config 的 strip 保持一致）。
    """
    url = str(url or "").strip()
    token = str(token or "").strip()
    if not url or not token:
        return {"ok": False, "message": "请先填写 Gitee 仓库 URL 与访问令牌"}
    parsed = parse_repo_url(url)
    if not parsed["ok"]:
        return {"ok": False, "message": "仓库 URL 格式错误"}
    status, resp = _gitee_get(f"/repos/{parsed['owner']}/{parsed['repo']}",
                              token, parsed["owner"], parsed["repo"])
    if status == 0:
        return {"ok": False, "message": "网络不可达，请检查网络连接"}
    detail = str(resp.get("message") or "") if isinstance(resp, dict) else ""
    if status == 401:
        return {"ok": False, "message": f"访问令牌无效（Gitee：{detail}）".strip()}
    if status == 403:
        return {"ok": False, "message": f"令牌无权访问该仓库（Gitee：{detail}）".strip()}
    if status == 404:
        return {"ok": False, "message": "仓库不存在或无权访问（私有仓库需令牌具备 projects 权限）"}
    if status != 200:
        msg = detail
        return {"ok": False, "message": f"连接失败（HTTP {status}）{msg}".strip()}
    return {"ok": True, "message": "连接成功"}


# ============================ 备份文件收集 ============================

BACKUP_FILE_MAP = {
    "workflows":     ("data/workflows",  "*"),        # glob 匹配 *.json
    "agents":        ("data/agents",     "*"),        # 不含 sessions/
    "knowledge":     ("data/knowledge",  "**"),       # 递归
    "mcp_servers":   ("config",          "mcp_servers.json"),
    "llm":           ("config",          "llm.json"),
    "secrets":       ("config",          "bridge_secrets.json"),
}


def collect_backup_files(scope: list, include_secrets: bool = False) -> list[dict]:
    """返回 [{"source": "data/workflows/xxx.json",
             "relative_name": "backups/daybreak-deck/data/workflows/xxx.json",
             "base64_content": str}]

    - 遍历 BACKUP_FILE_MAP 中 scope 包含的 key（保持 MAP 定义顺序）
    - include_secrets=False 时跳过 "secrets"
    - source 相对项目根，relative_name 为备份目标路径前缀
    """
    results: list[dict] = []
    for key, (dir_rel, pattern) in BACKUP_FILE_MAP.items():
        if key not in scope:
            continue
        if key == "secrets" and not include_secrets:
            continue
        base = _PROJECT_ROOT / dir_rel
        if pattern == "**":
            files = [p for p in base.rglob("*") if p.is_file()]
        elif pattern == "*":
            files = [p for p in base.glob("*.json") if p.is_file()]  # 顶层，不含子目录（sessions/）
        else:
            p = base / pattern
            files = [p] if p.is_file() else []
        for p in files:
            rel_source = p.relative_to(_PROJECT_ROOT).as_posix()
            results.append({
                "source": rel_source,
                "relative_name": f"{_BACKUP_PREFIX}{rel_source}",
                "base64_content": base64.b64encode(p.read_bytes()).decode("ascii"),
            })
    return results


# ============================ 备份执行 ============================

def _record_result(status: str, message: str) -> None:
    """把本次备份结果写回 config/backup.json。"""
    cfg = load_config()
    if status:
        cfg["last_backup_status"] = status
        cfg["last_error"] = message if status == "error" else ""
        if status == "ok":
            cfg["last_backup_at"] = datetime.now().isoformat(timespec="seconds")
    try:
        save_config(cfg)
    except Exception:
        pass  # 结果记录失败不影响本次备份的返回值


def run_backup(bus) -> dict:
    """读 load_config() 执行一次完整备份（逐文件 GET 查 sha → PUT 上传）。

    任一文件 401/403/500 → 立即中止，写 last_backup_status="error"。
    全部成功 → last_backup_status="ok"，last_backup_at=now.isoformat()。
    完成后 bus.emit("backup.done", {"status": ..., "message": ...})。
    """
    cfg = load_config()
    url = str(cfg.get("gitee_url") or "").strip()
    token = str(cfg.get("token") or "").strip()
    if not url or not token:
        return {"ok": False, "message": "未配置 Gitee 仓库 URL 或访问令牌"}
    parsed = parse_repo_url(url)
    if not parsed["ok"]:
        return {"ok": False, "message": "仓库 URL 格式错误"}
    owner, repo = parsed["owner"], parsed["repo"]

    files = collect_backup_files(cfg.get("scope") or [],
                                 bool(cfg.get("include_secrets", False)))
    if not files:
        _record_result("ok", "没有可备份的文件，已跳过")
        if bus is not None:
            bus.emit("backup.done", {"status": "ok", "message": "没有可备份的文件，已跳过"})
        return {"ok": True, "message": "没有可备份的文件，已跳过"}

    now = datetime.now().isoformat(timespec="seconds")
    for item in files:
        target = item["relative_name"]
        # 先查远端是否存在：404 → 创建（sha 空）；200 → 带 sha 更新
        status, resp = _gitee_get(
            f"/repos/{owner}/{repo}/contents/{target}?ref=master",
            token, owner, repo)
        if status in (401, 403):
            _record_result("error", f"访问令牌无效，无法访问 {target}")
            if bus is not None:
                bus.emit("backup.done", {"status": "error", "message": "访问令牌无效"})
            return {"ok": False, "message": "访问令牌无效"}
        if status == 0:
            _record_result("error", "网络不可达，请检查网络连接")
            if bus is not None:
                bus.emit("backup.done", {"status": "error", "message": "网络不可达，请检查网络连接"})
            return {"ok": False, "message": "网络不可达，请检查网络连接"}
        sha = ""
        if status == 200:
            # Gitee contents 的 200 响应体可能是 dict（文件）或 list（目录 / 不存在 → 200+[]）
            kind, payload = _parse_contents(resp)
            if kind == "dir":
                msg = f"目标路径在仓库中是目录而非文件：{target}"
                _record_result("error", msg)
                if bus is not None:
                    bus.emit("backup.done", {"status": "error", "message": msg})
                return {"ok": False, "message": msg}
            if kind == "bad":
                msg = f"查询 {target} 响应形态异常（HTTP 200）"
                _record_result("error", msg)
                if bus is not None:
                    bus.emit("backup.done", {"status": "error", "message": msg})
                return {"ok": False, "message": msg}
            if kind == "file":
                sha = str((payload or {}).get("sha") or "")
            # kind=="none"（Gitee 200+[]）→ 不存在，sha 空走创建
        elif status != 404:
            msg = str(resp.get("message") or "") if isinstance(resp, dict) else str(resp)
            _record_result("error", f"查询 {target} 失败（HTTP {status}）{msg}".strip())
            if bus is not None:
                bus.emit("backup.done", {"status": "error",
                                          "message": f"查询文件失败（HTTP {status}）"})
            return {"ok": False, "message": f"查询 {target} 失败（HTTP {status}）"}

        put_status, put_resp = _gitee_put_content(
            owner, repo, target, item["base64_content"],
            f"backup: {target} {now}", token, sha=sha)
        if put_status in (200, 201):
            continue
        if put_status in (401, 403, 500):
            _record_result("error", f"上传 {target} 失败（HTTP {put_status}）")
            if bus is not None:
                bus.emit("backup.done", {"status": "error",
                                          "message": f"上传失败（HTTP {put_status}）"})
            return {"ok": False, "message": f"上传 {target} 失败（HTTP {put_status}）"}
        if put_status == 409:
            _record_result("error", f"上传 {target} 冲突（远端文件已变化），请重试")
            if bus is not None:
                bus.emit("backup.done", {"status": "error", "message": "文件冲突（sha 不匹配）"})
            return {"ok": False, "message": "上传冲突（sha 不匹配）"}
        msg = str(put_resp.get("message") or "") if isinstance(put_resp, dict) else str(put_resp)
        _record_result("error", f"上传 {target} 失败（HTTP {put_status}）{msg}".strip())
        if bus is not None:
            bus.emit("backup.done", {"status": "error",
                                      "message": f"上传失败（HTTP {put_status}）"})
        return {"ok": False, "message": f"上传 {target} 失败（HTTP {put_status}）"}

    _record_result("ok", f"成功备份 {len(files)} 个文件")
    if bus is not None:
        bus.emit("backup.done", {"status": "ok", "message": f"成功备份 {len(files)} 个文件"})
    return {"ok": True, "message": f"成功备份 {len(files)} 个文件"}


# ============================ Cron 调度线程 ============================

_backup_scheduled_fired_minute: str = ""


def _backup_tick(bus) -> None:
    global _backup_scheduled_fired_minute
    cfg = load_config()
    if not cfg.get("enabled") or not str(cfg.get("cron") or "").strip():
        return
    now = datetime.now()
    key = now.strftime("%Y-%m-%d %H:%M")  # 当前分钟 key
    if key == _backup_scheduled_fired_minute:
        return  # 同一分钟只触发一次
    try:
        if not schedule_service.matches(str(cfg["cron"]), now):
            return
    except schedule_service.ScheduleError:
        return  # 配置非法（如保存后 cron 被改坏）→ 本 tick 跳过
    _backup_scheduled_fired_minute = key
    # 后台线程执行，避免 Gitee 上传阻塞 10s tick 循环
    threading.Thread(target=run_backup, args=(bus,),
                     name="backup-run", daemon=True).start()


def start_backup_scheduler(bus) -> threading.Thread:
    """启动 daemon 调度线程，每 10s tick；命中 Cron 分钟在后台线程跑 run_backup。"""
    def loop():
        while True:
            try:
                _backup_tick(bus)
            except Exception as e:  # 单次异常不能让调度线程退出
                print(f"[backup] 轮询异常：{type(e).__name__}: {e}")
            time.sleep(10.0)

    t = threading.Thread(target=loop, name="backup-scheduler", daemon=True)
    t.start()
    return t


# ============================ 还原备份 ============================

def list_backup_files(bus) -> dict:
    """列出 Gitee 仓库 backups/daybreak-deck/ 目录下所有已备份文件。

    采用 BFS 递归遍历 Gitee contents API（max_depth=5 层）：
      GET /repos/{owner}/{repo}/contents/{path}
      返回 list（目录条目）或 dict（单个文件）；type=="file" → 收集，type=="dir" → 继续遍历。

    返回：
      成功 → {"ok": True, "files": [{"path": "...", "last_modified": "..."}]}
      目录不存在（404）→ {"ok": True, "files": []}
      401/403 → {"ok": False, "message": "访问令牌无效"}
      网络错误 → {"ok": False, "message": "网络不可达"}
      URL 格式错误 → {"ok": False, "message": "仓库 URL 格式错误"}
    """
    cfg = load_config()
    url = str(cfg.get("gitee_url") or "").strip()
    token = str(cfg.get("token") or "").strip()
    if not url or not token:
        return {"ok": False, "message": "未配置 Gitee 仓库 URL 或访问令牌"}
    parsed = parse_repo_url(url)
    if not parsed["ok"]:
        return {"ok": False, "message": "仓库 URL 格式错误"}
    owner, repo = parsed["owner"], parsed["repo"]

    root_prefix = _BACKUP_PREFIX.rstrip("/")  # "backups/daybreak-deck"
    # BFS 遍历
    queue = collections.deque([root_prefix])
    results = []
    MAX_DEPTH = 5  # backups/daybreak-deck/data/workflows/xxx.json = 5 段
    while queue:
        current_dir = queue.popleft()
        depth = current_dir.count("/")
        if depth > MAX_DEPTH:
            continue
        encoded_path = urllib.parse.quote(current_dir, safe="/")
        status, resp = _gitee_get(f"/repos/{owner}/{repo}/contents/{encoded_path}?ref=master",
                                  token, owner, repo)
        if status in (401, 403):
            return {"ok": False, "message": "访问令牌无效"}
        if status == 0:
            return {"ok": False, "message": "网络不可达"}
        if status == 404:
            continue  # 目录不存在，跳过
        if status != 200:
            continue  # 其他 HTTP 错误跳过
        # Gitee API 返回目录时返回 list，返回单个文件时返回 dict
        items = resp if isinstance(resp, list) else [resp]
        for item in items:
            if not isinstance(item, dict):
                continue
            item_type = item.get("type", "")
            item_path = item.get("path", "")
            if item_type == "file":
                results.append({
                    "path": item_path,
                    "last_modified": str(item.get("last_modified") or ""),
                })
            elif item_type == "dir":
                queue.append(item_path)
    return {"ok": True, "files": results}


def restore_files(paths: list, bus) -> dict:
    """从 Gitee 仓库下载路径列表（如 ["backups/daybreak-deck/data/workflows/xxx.json"]），
    解码 base64 写回本地对应路径（去掉前缀）。

    - 本地同名文件存在 → 先快照到 data/.backup_restore_snapshot/{YYYYMMDD_HHMMSS}/
    - 父目录不存在 → makedirs
    - 任一文件 401/网络错误 → 立即中止，返回 {"ok": False, "message": "..."}
    - 全部成功 → {"ok": True, "restored": N, "message": "成功还原 N 个文件"}

    完成后 bus.emit("backup.restore_done", {"status": ..., "message": ..., "count": N})
    """
    if not paths or not isinstance(paths, list):
        return {"ok": False, "message": "未指定要还原的文件"}
    # 只允许 backups/daybreak-deck/ 前缀路径（防目录穿越）
    for p in paths:
        if not str(p).startswith(_BACKUP_PREFIX):
            return {"ok": False, "message": f"非法路径：{p}"}

    cfg = load_config()
    url = str(cfg.get("gitee_url") or "").strip()
    token = str(cfg.get("token") or "").strip()
    if not url or not token:
        return {"ok": False, "message": "未配置 Gitee 仓库 URL 或访问令牌"}
    parsed = parse_repo_url(url)
    if not parsed["ok"]:
        return {"ok": False, "message": "仓库 URL 格式错误"}
    owner, repo = parsed["owner"], parsed["repo"]

    # 快照目录
    import shutil
    snapshot_dir = _PROJECT_ROOT / "data" / ".backup_restore_snapshot" / \
        datetime.now().strftime("%Y%m%d_%H%M%S")
    snapshot_dir_created = False

    def _snapshot(local_file: Path) -> None:
        nonlocal snapshot_dir_created
        if not local_file.is_file():
            return
        dest = snapshot_dir / local_file.relative_to(_PROJECT_ROOT)
        if not snapshot_dir_created:
            dest.parent.mkdir(parents=True, exist_ok=True)
            snapshot_dir_created = True
        shutil.copy2(local_file, dest)

    restored = 0
    for remote_path in paths:
        local_rel = str(remote_path)[len(_BACKUP_PREFIX):]  # 去掉 "backups/daybreak-deck/"
        local_file = (_PROJECT_ROOT / local_rel).resolve()
        # 防目录穿越
        try:
            local_file.relative_to(_PROJECT_ROOT)
        except ValueError:
            return {"ok": False, "message": f"非法本地路径：{local_rel}"}

        # 快照已有本地文件
        _snapshot(local_file)

        # 下载
        status, resp = _gitee_get(f"/repos/{owner}/{repo}/contents/{remote_path}?ref=master",
                                  token, owner, repo)
        if status in (401, 403):
            msg = f"访问令牌无效，无法还原 {local_rel}"
            if bus is not None:
                bus.emit("backup.restore_done", {"status": "error", "message": msg, "count": restored})
            return {"ok": False, "message": "访问令牌无效"}
        if status == 0:
            msg = f"网络不可达，无法还原 {local_rel}"
            if bus is not None:
                bus.emit("backup.restore_done", {"status": "error", "message": msg, "count": restored})
            return {"ok": False, "message": "网络不可达"}
        if status == 404:
            msg = f"Gitee 仓库中文件不存在：{remote_path}"
            if bus is not None:
                bus.emit("backup.restore_done", {"status": "error", "message": msg, "count": restored})
            return {"ok": False, "message": f"Gitee 仓库中文件不存在：{remote_path}"}
        if status != 200:
            msg = f"查询 {remote_path} 失败（HTTP {status}）"
            if bus is not None:
                bus.emit("backup.restore_done", {"status": "error", "message": msg, "count": restored})
            return {"ok": False, "message": msg}

        # Gitee contents 的 200 响应体可能是 list（不存在 → 200+[] / 目录），先归一化
        kind, payload = _parse_contents(resp)
        if kind != "file" or not isinstance(payload, dict):
            msg = f"Gitee 仓库中文件不存在：{remote_path}"
            if bus is not None:
                bus.emit("backup.restore_done", {"status": "error", "message": msg, "count": restored})
            return {"ok": False, "message": msg}

        # 解码并写入
        content_b64 = str(payload.get("content") or "")
        if not content_b64:
            msg = f"文件内容为空：{remote_path}"
            if bus is not None:
                bus.emit("backup.restore_done", {"status": "error", "message": msg, "count": restored})
            return {"ok": False, "message": msg}
        try:
            data = base64.b64decode(content_b64)
        except Exception:
            msg = f"Base64 解码失败：{remote_path}"
            if bus is not None:
                bus.emit("backup.restore_done", {"status": "error", "message": msg, "count": restored})
            return {"ok": False, "message": msg}

        local_file.parent.mkdir(parents=True, exist_ok=True)
        local_file.write_bytes(data)
        restored += 1

    msg = f"成功还原 {restored} 个文件"
    if bus is not None:
        bus.emit("backup.restore_done", {"status": "ok", "message": msg, "count": restored})
    return {"ok": True, "restored": restored, "message": msg}
