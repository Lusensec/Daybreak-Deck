"""Skill 社区：代理 SkillHub（skillhub.cn）公开 API，支持榜单、搜索与一键安装。

浏览器直连 SkillHub API 会被 CORS 拦截，因此统一由后端代理请求。
安装流程复用 skill_service 的安全解压与目录校验，并在安装目录写入
_market.json 记录来源信息，供前端展示「已安装 / 可更新」。
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from pathlib import Path

from . import skill_service
from .skill_service import SkillError

_API_BASE = "https://api.skillhub.cn"
_COS_BASE = "https://skillhub-1388575217.cos.ap-guangzhou.myqcloud.com/skills"
_UA = "DaybreakToolbox/1.0 (+https://skillhub.cn)"
_TIMEOUT = 15
_DOWNLOAD_TIMEOUT = 60
_MAX_JSON_BYTES = 8 * 1024 * 1024
_MAX_ZIP_BYTES = 50 * 1024 * 1024
_CACHE_TTL = 300
_CACHE: dict = {}

MARKET_TABS = ("hot", "trending", "featured", "newest", "recommended", "paid")


# ============================ HTTP ============================

def _get_json(url: str) -> dict:
    req = urllib.request.Request(
        url, headers={"User-Agent": _UA, "Accept": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=_TIMEOUT) as resp:
            data = resp.read(_MAX_JSON_BYTES + 1)
    except (urllib.error.URLError, OSError) as e:
        raise SkillError("SKILL_MARKET_FAILED", f"访问 SkillHub 失败：{e}") from None
    if len(data) > _MAX_JSON_BYTES:
        raise SkillError("SKILL_MARKET_FAILED", "SkillHub 返回数据过大")
    try:
        payload = json.loads(data.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        raise SkillError("SKILL_MARKET_FAILED", "SkillHub 返回了无法解析的数据") from None
    return payload if isinstance(payload, dict) else {}


def _num(value) -> int:
    try:
        return int(value or 0)
    except (TypeError, ValueError):
        return 0


def _normalize_skill(item: dict) -> dict:
    """把 SkillHub 返回的字段统一成前端使用的结构。"""
    if not isinstance(item, dict):
        return {}
    ns = item.get("namespace") if isinstance(item.get("namespace"), dict) else {}
    labels = item.get("labels") if isinstance(item.get("labels"), dict) else {}
    publisher = item.get("publisher")
    if isinstance(publisher, dict):
        author = publisher.get("name") or publisher.get("handle") or ""
    else:
        author = str(publisher or item.get("owner_name") or "")
    slug = str(item.get("slug") or ns.get("publicSlug") or ns.get("canonicalName") or "")
    handle = str(ns.get("handle") or item.get("namespace") or "")
    return {
        "id": _market_id(slug),
        "slug": slug,
        "namespace": handle,
        "name": str(item.get("displayName") or item.get("name") or slug or ""),
        "description": str(
            item.get("summary") or item.get("description") or item.get("description_zh") or ""),
        "version": str(item.get("version") or ""),
        "category": str(item.get("category") or ""),
        "author": str(author),
        "icon": str(item.get("icon_url") or item.get("icon") or ""),
        "installs": _num(item.get("installs")),
        "stars": _num(item.get("stars")),
        "source": str(item.get("source") or ""),
        "namespace_label": str(ns.get("canonicalName") or handle),
        "requires_api_key": bool(labels.get("requires_api_key")
                                 or item.get("requires_api_key")),
        "homepage": str(item.get("homepage") or ""),
    }


def _normalize_list(items) -> list:
    out = []
    for item in items or []:
        data = _normalize_skill(item)
        if data.get("slug"):
            out.append(data)
    return out


def _market_id(slug) -> str:
    """slug → 本地安装目录 ID（仅字母数字下划线短横线，最长 64）。"""
    raw = str(slug or "").strip().lower()
    cleaned = re.sub(r"[^A-Za-z0-9_-]+", "-", raw).strip("-_")[:64].strip("-_")
    if cleaned and skill_service._ID_RE.match(cleaned):
        return cleaned
    digest = (hashlib.sha1(raw.encode("utf-8")).hexdigest()[:12]
              if raw else uuid.uuid4().hex[:12])
    return f"skill_{digest}"


# ============================ 列表 / 搜索 ============================

def list_market(tab) -> list:
    key = str(tab or "hot").strip().lower()
    if key not in MARKET_TABS:
        key = "hot"
    now = time.monotonic()
    hit = _CACHE.get(key)
    if hit and now - hit[0] < _CACHE_TTL:
        return [dict(x) for x in hit[1]]
    payload = _get_json(f"{_API_BASE}/api/v1/showcase/{key}")
    skills = _normalize_list(payload.get("skills"))
    _CACHE[key] = (now, skills)
    return [dict(x) for x in skills]


def search_market(q, limit=30) -> list:
    text = str(q or "").strip()
    if not text:
        return list_market("hot")
    try:
        count = max(1, min(int(limit or 30), 50))
    except (TypeError, ValueError):
        count = 30
    url = (f"{_API_BASE}/api/v1/search?"
           f"q={urllib.parse.quote(text)}&limit={count}")
    payload = _get_json(url)
    return _normalize_list(payload.get("results"))


# ============================ 下载 / 安装 ============================

def _download_zip(slug: str, namespace: str, version: str, dest: Path) -> None:
    params = {"slug": slug}
    if namespace:
        params["namespace"] = namespace
    if version:
        params["version"] = version
    urls = [f"{_API_BASE}/api/v1/download?{urllib.parse.urlencode(params)}"]
    if slug:
        urls.append(f"{_COS_BASE}/{urllib.parse.quote(slug)}.zip")

    last_error = ""
    for url in urls:
        try:
            req = urllib.request.Request(url, headers={"User-Agent": _UA})
            with urllib.request.urlopen(req, timeout=_DOWNLOAD_TIMEOUT) as resp:
                total = 0
                with open(dest, "wb") as fh:
                    while True:
                        chunk = resp.read(65536)
                        if not chunk:
                            break
                        total += len(chunk)
                        if total > _MAX_ZIP_BYTES:
                            raise SkillError("SKILL_MARKET_FAILED",
                                             "Skill 包超过 50MB 限制")
                        fh.write(chunk)
            if dest.stat().st_size > 0:
                return
            last_error = "下载内容为空"
        except SkillError:
            raise
        except (urllib.error.URLError, OSError) as e:
            last_error = str(e)
        dest.unlink(missing_ok=True)
    raise SkillError("SKILL_MARKET_FAILED", f"下载 Skill 包失败：{last_error or '未知错误'}")


def _write_market_meta(target: Path, *, slug: str, namespace: str, version: str,
                       display_name: str, summary: str, author: str,
                       homepage: str, requires_api_key: bool) -> None:
    data = {
        "slug": slug,
        "namespace": namespace,
        "version": version,
        "displayName": display_name,
        "summary": summary,
        "publisher": author,
        "homepage": homepage,
        "requires_api_key": bool(requires_api_key),
        "source": "skillhub",
        "installed_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
    }
    (target / "_market.json").write_text(
        json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")


def install_market(slug, namespace="", version="", force=False, *,
                   display_name="", summary="", author="", homepage="",
                   requires_api_key=False) -> dict:
    """下载并安装 SkillHub 上的 Skill；同 ID 已存在时需 force=True 才覆盖。"""
    slug = str(slug or "").strip()
    if not slug:
        raise SkillError("SKILL_MARKET_BAD_SLUG", "缺少 Skill slug")
    namespace = str(namespace or "").strip()
    version = str(version or "").strip()
    skill_id = _market_id(slug)

    root = skill_service.skills_dir()
    root.mkdir(parents=True, exist_ok=True)
    staging = root / f".market-{uuid.uuid4().hex}"
    staging.mkdir(parents=True, exist_ok=True)
    try:
        zip_path = staging / "package.zip"
        _download_zip(slug, namespace, version, zip_path)

        work = staging / "src"
        work.mkdir(parents=True, exist_ok=True)
        skill_service._extract_zip(zip_path, work)
        skill_root = skill_service._find_skill_root(work)

        meta, _body = skill_service._parse_frontmatter(
            (skill_root / "SKILL.md").read_text(encoding="utf-8"))
        pkg_meta = {}
        pkg_file = skill_root / "_meta.json"
        if pkg_file.is_file():
            try:
                loaded = json.loads(pkg_file.read_text(encoding="utf-8"))
                if isinstance(loaded, dict):
                    pkg_meta = loaded
            except (OSError, ValueError):
                pkg_meta = {}

        target = root / skill_id
        if target.exists() and not force:
            raise SkillError("SKILL_EXISTS", f"Skill 已安装：{skill_id}")

        actual_version = (version or str(meta.get("version") or "").strip()
                          or str(pkg_meta.get("version") or "").strip())
        _write_market_meta(
            skill_root,
            slug=slug,
            namespace=namespace,
            version=actual_version,
            display_name=(display_name or str(meta.get("displayname") or "").strip()
                          or str(meta.get("name") or "").strip() or slug),
            summary=(summary or str(meta.get("summary") or "").strip()
                     or str(meta.get("description") or "").strip()),
            author=(author or str(meta.get("author") or "").strip()
                    or str(pkg_meta.get("ownerId") or "").strip()),
            homepage=homepage,
            requires_api_key=requires_api_key,
        )

        backup = None
        if target.exists():
            backup = root / f".old-{skill_id}-{uuid.uuid4().hex}"
            os.replace(target, backup)
        try:
            os.replace(skill_root, target)
        except OSError:
            if backup and backup.exists() and not target.exists():
                os.replace(backup, target)
            raise
        if backup and backup.exists():
            shutil.rmtree(backup, ignore_errors=True)
        return {"ok": True, "skill": skill_service.get_skill(skill_id)}
    except SkillError:
        raise
    except OSError as e:
        raise SkillError("SKILL_MARKET_FAILED", f"安装失败：{e}") from None
    finally:
        shutil.rmtree(staging, ignore_errors=True)
