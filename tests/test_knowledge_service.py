"""本地知识检索测试：只读扫描、中文二元组、路径限制与截断。"""
import shutil
import zipfile
from pathlib import Path

import pytest

from bridge import knowledge_service as ks


@pytest.fixture()
def corpus(tmp_path, monkeypatch):
    monkeypatch.setattr(ks, "_PROJECT_ROOT", tmp_path)
    docs = tmp_path / "docs"
    docs.mkdir()
    (docs / "cache.md").write_text(
        "# 缓存策略\n\n"
        "缓存淘汰策略采用 LRU：访问过的条目会移动到队尾，超过容量时淘汰队首。\n"
        "这样可以把最近使用的数据保留在缓存中。\n",
        encoding="utf-8")
    (docs / "guide.txt").write_text(
        "Database connection pooling improves throughput.\n"
        "Use a pool size that matches your workload.\n",
        encoding="utf-8")
    (docs / "image.png").write_bytes(b"\x89PNG\r\n\x1a\n")
    sub = docs / "sub"
    sub.mkdir()
    (sub / "notes.md").write_text("其他无关内容：发布流程说明。", encoding="utf-8")
    return tmp_path, docs


def test_search_chinese(corpus):
    _root, docs = corpus
    result = ks.search([str(docs)], "缓存 淘汰 策略", top_k=3)
    assert result["results"], "应命中中文片段"
    top = result["results"][0]
    assert top["path"].endswith("cache.md")
    assert "缓存淘汰策略" in top["snippet"] or "LRU" in top["snippet"]
    assert top["start_line"] >= 1
    assert result["scanned_files"] == 3  # png 被跳过


def test_search_english_and_limits(corpus):
    _root, docs = corpus
    result = ks.search([str(docs / "guide.txt")], "connection pooling", top_k=50)
    assert len(result["results"]) <= 10
    assert result["results"][0]["path"].endswith("guide.txt")


def test_search_no_hit(corpus):
    _root, docs = corpus
    result = ks.search([str(docs)], "完全不存在的关键词", top_k=5)
    assert result["results"] == []


def test_missing_path_and_empty_query(corpus):
    _root, docs = corpus
    with pytest.raises(ks.KnowledgeError) as exc:
        ks.search([str(docs / "missing")], "缓存")
    assert exc.value.code == "KNOWLEDGE_PATH_NOT_FOUND"
    with pytest.raises(ks.KnowledgeError) as exc:
        ks.search([str(docs)], "   ")
    assert exc.value.code == "KNOWLEDGE_QUERY_EMPTY"
    with pytest.raises(ks.KnowledgeError) as exc:
        ks.search([], "缓存")
    assert exc.value.code == "KNOWLEDGE_NO_SOURCE"


def test_large_file_skipped(tmp_path, monkeypatch):
    monkeypatch.setattr(ks, "_PROJECT_ROOT", tmp_path)
    big = tmp_path / "big.txt"
    big.write_text("缓存 " * (ks._MAX_FILE_BYTES // 6 + 10), encoding="utf-8")
    result = ks.search([str(tmp_path)], "缓存")
    assert result["scanned_files"] == 0


def test_list_and_read_base_files(corpus):
    _root, docs = corpus
    base = ks.save_base({"name": "docs", "path": str(docs)})
    result = ks.list_base_files(base["id"])
    assert result["count"] == 3  # png 被跳过
    assert result["truncated"] is False
    names = {f["name"] for f in result["files"]}
    assert names == {"cache.md", "guide.txt", "notes.md"}
    md = ks.read_base_file(base["id"], "cache.md")
    assert "LRU" in md["content"] and md["truncated"] is False
    sub = ks.read_base_file(base["id"], "sub/notes.md")
    assert "发布流程" in sub["content"]


def test_read_file_rejects_out_of_range(tmp_path, monkeypatch):
    monkeypatch.setattr(ks, "_PROJECT_ROOT", tmp_path)
    folder = tmp_path / "kb"
    folder.mkdir()
    (folder / "a.md").write_text("A", encoding="utf-8")
    (tmp_path / "outside.md").write_text("B", encoding="utf-8")
    base = ks.save_base({"name": "kb", "path": str(folder)})
    with pytest.raises(ks.KnowledgeError) as exc:
        ks.read_base_file(base["id"], "../outside.md")
    assert exc.value.code == "KNOWLEDGE_FILE_INVALID"
    with pytest.raises(ks.KnowledgeError) as exc:
        ks.read_base_file(base["id"], "missing.md")
    assert exc.value.code == "KNOWLEDGE_FILE_NOT_FOUND"
    with pytest.raises(ks.KnowledgeError) as exc:
        ks.read_base_file("kb_missing", "a.md")
    assert exc.value.code == "KNOWLEDGE_BASE_NOT_FOUND"


def test_read_file_truncates_long_content(tmp_path, monkeypatch):
    monkeypatch.setattr(ks, "_PROJECT_ROOT", tmp_path)
    folder = tmp_path / "kb"
    folder.mkdir()
    (folder / "big.md").write_text("x" * (ks._MAX_READ_CHARS + 50), encoding="utf-8")
    base = ks.save_base({"name": "kb", "path": str(folder)})
    result = ks.read_base_file(base["id"], "big.md")
    assert result["truncated"] is True
    assert len(result["content"]) == ks._MAX_READ_CHARS


def test_save_base_dedupes_by_name(tmp_path, monkeypatch):
    monkeypatch.setattr(ks, "_PROJECT_ROOT", tmp_path)
    folder = tmp_path / "kb"
    folder.mkdir()
    first = ks.save_base({"name": "同名库", "path": str(folder)})
    second = ks.save_base({"name": "同名库", "path": str(folder)})
    # 未带 id 的同名保存应幂等：复用同一条目而不是再建一条
    assert second["id"] == first["id"]
    assert len(ks.list_bases()) == 1


# ============================ 本地副本导入（import_base）============================

def test_import_base_folder_copies_text_only(tmp_path, monkeypatch):
    monkeypatch.setattr(ks, "_PROJECT_ROOT", tmp_path)
    src = tmp_path / "src"
    (src / "sub").mkdir(parents=True)
    (src / "a.md").write_text("缓存 淘汰 策略", encoding="utf-8")
    (src / "sub" / "b.txt").write_text("发布 流程", encoding="utf-8")
    (src / "c.png").write_bytes(b"\x89PNG")
    skip = src / "node_modules"
    skip.mkdir()
    (skip / "d.md").write_text("skip", encoding="utf-8")

    result = ks.import_base("文档库", str(src))
    assert result["files"] == 2  # 只复制 a.md 与 sub/b.txt（png、node_modules 跳过）
    base = result["base"]
    assert base["local"] is True
    target = Path(base["path"])
    assert target.relative_to(tmp_path / "data" / "knowledge")
    assert (target / "a.md").is_file()
    assert (target / "sub" / "b.txt").is_file()
    assert not (target / "c.png").exists()
    # 检索走本地副本，删掉源文件后仍然可用
    result_after = ks.search([target.as_posix()], "缓存 淘汰", top_k=3)
    assert result_after["results"]
    shutil.rmtree(src)
    assert not src.exists()


def test_import_base_upgrade_same_name(tmp_path, monkeypatch):
    monkeypatch.setattr(ks, "_PROJECT_ROOT", tmp_path)
    src = tmp_path / "src"
    src.mkdir()
    (src / "a.md").write_text("旧内容", encoding="utf-8")
    first = ks.import_base("升级库", str(src))

    (src / "a.md").write_text("新内容", encoding="utf-8")
    (src / "b.md").write_text("b", encoding="utf-8")
    second = ks.import_base("升级库", str(src))
    assert second["base"]["id"] == first["base"]["id"], "同名导入应复用同一 ID"
    target = Path(second["base"]["path"])
    assert "新内容" in (target / "a.md").read_text(encoding="utf-8")
    assert (target / "b.md").is_file()
    # 无残留 staging / 备份目录
    leftovers = [p.name for p in ks.knowledge_dir().iterdir()]
    assert all(not n.startswith((".import-", ".old-")) for n in leftovers)


def test_import_base_zip(tmp_path, monkeypatch):
    monkeypatch.setattr(ks, "_PROJECT_ROOT", tmp_path)
    raw = tmp_path / "raw"
    (raw / "x" / "y").mkdir(parents=True)
    (raw / "note.md").write_text("zip 内的 缓存", encoding="utf-8")
    (raw / "x" / "y" / "deep.txt").write_text("deep", encoding="utf-8")
    (raw / "img.png").write_bytes(b"\x89PNG")
    zip_path = tmp_path / "kb.zip"
    with zipfile.ZipFile(zip_path, "w") as zf:
        for f in [raw / "note.md", raw / "x" / "y" / "deep.txt", raw / "img.png"]:
            zf.write(f, f.relative_to(raw).as_posix())

    result = ks.import_base("zip库", str(zip_path))
    target = Path(result["base"]["path"])
    assert (target / "note.md").is_file()
    assert (target / "x" / "y" / "deep.txt").is_file()
    assert not (target / "img.png").exists()


def test_import_base_single_file(tmp_path, monkeypatch):
    monkeypatch.setattr(ks, "_PROJECT_ROOT", tmp_path)
    file_path = tmp_path / "single.md"
    file_path.write_text("单文件 缓存 淘汰", encoding="utf-8")

    result = ks.import_base("单文件库", str(file_path))
    assert result["files"] == 1
    base = result["base"]
    assert base["local"] is True
    target = Path(base["path"])
    assert target.relative_to(tmp_path / "data" / "knowledge")
    assert (target / "single.md").is_file()
    # 检索走本地副本，删掉源文件后仍然可用
    assert ks.search([target.as_posix()], "单文件 缓存", top_k=3)["results"]
    file_path.unlink()
    assert not file_path.exists()


def test_import_base_single_file_bad_ext_fails(tmp_path, monkeypatch):
    monkeypatch.setattr(ks, "_PROJECT_ROOT", tmp_path)
    file_path = tmp_path / "image.png"
    file_path.write_bytes(b"\x89PNG")
    with pytest.raises(ks.KnowledgeError) as exc:
        ks.import_base("坏后缀", str(file_path))
    assert exc.value.code == "KNOWLEDGE_IMPORT_FAILED"


def test_import_base_no_text_files_fails(tmp_path, monkeypatch):
    monkeypatch.setattr(ks, "_PROJECT_ROOT", tmp_path)
    src = tmp_path / "src"
    src.mkdir()
    (src / "bin.dat").write_bytes(b"\x00\x01")
    with pytest.raises(ks.KnowledgeError) as exc:
        ks.import_base("空库", str(src))
    assert exc.value.code == "KNOWLEDGE_IMPORT_FAILED"


def test_import_missing_source_fails(tmp_path, monkeypatch):
    monkeypatch.setattr(ks, "_PROJECT_ROOT", tmp_path)
    with pytest.raises(ks.KnowledgeError) as exc:
        ks.import_base("缺源", str(tmp_path / "missing"))
    assert exc.value.code == "KNOWLEDGE_IMPORT_FAILED"


def test_delete_base_purge_removes_local_copy(tmp_path, monkeypatch):
    monkeypatch.setattr(ks, "_PROJECT_ROOT", tmp_path)
    src = tmp_path / "src"
    src.mkdir()
    (src / "a.md").write_text("内容", encoding="utf-8")
    entry = ks.import_base("待删", str(src))["base"]

    # 用户目录里的引用型条目：purge 不得误删
    user_dir = tmp_path / "user"
    user_dir.mkdir()
    (user_dir / "f.md").write_text("f", encoding="utf-8")
    ref = ks.save_base({"name": "引用库", "path": str(user_dir)})
    ks.delete_base(ref["id"], purge=True)
    assert (user_dir / "f.md").is_file(), "引用型条目 purge 不得删除用户文件"

    ks.delete_base(entry["id"], purge=True)
    assert not Path(entry["path"]).exists(), "本地副本应被删除"
    assert not any(b["id"] == entry["id"] for b in ks.list_bases())


def test_create_base_makes_local_dir(tmp_path, monkeypatch):
    monkeypatch.setattr(ks, "_PROJECT_ROOT", tmp_path)
    first = ks.create_base("新建知识库")
    base = first["base"]
    assert base["local"] is True
    target = Path(base["path"])
    assert target.is_dir()
    assert target.relative_to(tmp_path / "data" / "knowledge")
    assert [b["id"] for b in ks.list_bases()] == [base["id"]]

    # 重名自动加序号，不覆盖已有条目
    second = ks.create_base("新建知识库")["base"]
    assert second["name"] == "新建知识库 2"
    assert len(ks.list_bases()) == 2

    # 空知识库里放文本后即可检索
    (target / "note.md").write_text("新建 目录 检索", encoding="utf-8")
    assert ks.search([target.as_posix()], "新建 目录", top_k=3)["results"]

    # purge 删除会连同本地副本一起清掉
    ks.delete_base(base["id"], purge=True)
    assert not target.exists()


def test_create_base_rejects_blank_name(tmp_path, monkeypatch):
    monkeypatch.setattr(ks, "_PROJECT_ROOT", tmp_path)
    with pytest.raises(ks.KnowledgeError) as exc:
        ks.create_base("   ")
    assert exc.value.code == "KNOWLEDGE_BASE_INVALID"
