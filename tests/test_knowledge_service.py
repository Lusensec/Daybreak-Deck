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


def test_save_base_local_copy_keeps_local(tmp_path, monkeypatch):
    """编辑（save_base）本地副本库后仍保留 local 标记，避免前端误判为外部引用。"""
    monkeypatch.setattr(ks, "_PROJECT_ROOT", tmp_path)
    base = ks.create_base("本地库")["base"]
    assert base["local"] is True
    updated = ks.save_base(
        {"id": base["id"], "name": "本地库", "path": base["path"], "description": "新说明"})
    assert updated["local"] is True
    assert updated["description"] == "新说明"


def test_save_base_file_writes_back(tmp_path, monkeypatch):
    """save_base_file：把编辑内容写回库内文本文件。"""
    monkeypatch.setattr(ks, "_PROJECT_ROOT", tmp_path)
    base = ks.create_base("编辑库")["base"]
    src = tmp_path / "src"
    src.mkdir()
    (src / "a.md").write_text("旧", encoding="utf-8")
    ks.import_into(base["id"], str(src))
    target = Path(base["path"])
    r = ks.save_base_file(base["id"], "a.md", "新内容")
    assert r["ok"] is True
    assert (target / "a.md").read_text(encoding="utf-8") == "新内容"


def test_save_base_file_rejects_out_of_range(tmp_path, monkeypatch):
    """save_base_file：越界路径（../）不得写出库目录。"""
    monkeypatch.setattr(ks, "_PROJECT_ROOT", tmp_path)
    base = ks.create_base("越界库")["base"]
    src = tmp_path / "src"
    src.mkdir()
    (src / "a.md").write_text("x", encoding="utf-8")
    ks.import_into(base["id"], str(src))
    with pytest.raises(ks.KnowledgeError) as exc:
        ks.save_base_file(base["id"], "../../evil.md", "hack")
    assert exc.value.code in ("KNOWLEDGE_FILE_INVALID", "KNOWLEDGE_FILE_NOT_FOUND")
    assert not (tmp_path / "evil.md").exists()


# ============================ Agent knowledge_write（agent_write_file / writable_bases）============================

def test_agent_write_file_creates_new(tmp_path, monkeypatch):
    """agent_write_file：新建子目录文件与覆盖已有文件。"""
    monkeypatch.setattr(ks, "_PROJECT_ROOT", tmp_path)
    base = ks.create_base("写入库")["base"]
    target = Path(base["path"])
    r = ks.agent_write_file(base["id"], "notes/a.md", "新文件")
    assert r["ok"] is True
    assert r["path"] == "notes/a.md"
    assert (target / "notes" / "a.md").read_text(encoding="utf-8") == "新文件"
    ks.agent_write_file(base["id"], "notes/a.md", "覆盖")
    assert (target / "notes" / "a.md").read_text(encoding="utf-8") == "覆盖"


def test_agent_write_file_rejects_external_base(tmp_path, monkeypatch):
    """agent_write_file：外部引用库只读，不得写入。"""
    monkeypatch.setattr(ks, "_PROJECT_ROOT", tmp_path)
    user = tmp_path / "user"
    user.mkdir()
    (user / "f.md").write_text("f", encoding="utf-8")
    ref = ks.save_base({"name": "只读引用库", "path": str(user)})
    assert ref.get("local") is not True
    with pytest.raises(ks.KnowledgeError) as exc:
        ks.agent_write_file(ref["id"], "x.md", "x")
    assert exc.value.code == "KNOWLEDGE_BASE_READ_ONLY"
    assert not (user / "x.md").exists()


def test_agent_write_file_rejects_traversal_and_bad_ext(tmp_path, monkeypatch):
    """agent_write_file：越界路径与非文本后缀拒绝。"""
    monkeypatch.setattr(ks, "_PROJECT_ROOT", tmp_path)
    base = ks.create_base("越界写入库")["base"]
    with pytest.raises(ks.KnowledgeError) as exc:
        ks.agent_write_file(base["id"], "../../evil.md", "hack")
    assert exc.value.code == "KNOWLEDGE_FILE_INVALID"
    assert not (tmp_path / "evil.md").exists()
    with pytest.raises(ks.KnowledgeError) as exc:
        ks.agent_write_file(base["id"], "img.png", "x")
    assert exc.value.code == "KNOWLEDGE_FILE_INVALID"


def test_agent_write_file_size_limit(tmp_path, monkeypatch):
    """agent_write_file：内容超 1MB 拒绝。"""
    monkeypatch.setattr(ks, "_PROJECT_ROOT", tmp_path)
    base = ks.create_base("超限写入库")["base"]
    with pytest.raises(ks.KnowledgeError) as exc:
        ks.agent_write_file(base["id"], "big.md", "x" * (ks._MAX_FILE_BYTES + 1))
    assert exc.value.code == "KNOWLEDGE_FILE_TOO_LARGE"


def test_writable_bases_filters_external(tmp_path, monkeypatch):
    """writable_bases：只返回本地可写库；ID 缺失抛错。"""
    monkeypatch.setattr(ks, "_PROJECT_ROOT", tmp_path)
    local = ks.create_base("可写库")["base"]
    user = tmp_path / "u2"
    user.mkdir()
    (user / "f.md").write_text("f", encoding="utf-8")
    ref = ks.save_base({"name": "只读引用库2", "path": str(user)})
    assert ks.writable_bases([local["id"], ref["id"]]) == [
        {"id": local["id"], "name": "可写库"}]
    assert ks.writable_bases([ref["id"]]) == []
    with pytest.raises(ks.KnowledgeError) as exc:
        ks.writable_bases([local["id"], "kb_missing_write"])
    assert exc.value.code == "KNOWLEDGE_BASE_NOT_FOUND"


# ============================ 本地知识库追加导入（import_into）============================

def test_import_into_folder_copies_text_only(tmp_path, monkeypatch):
    monkeypatch.setattr(ks, "_PROJECT_ROOT", tmp_path)
    src = tmp_path / "src"
    (src / "sub").mkdir(parents=True)
    (src / "a.md").write_text("缓存 淘汰 策略", encoding="utf-8")
    (src / "sub" / "b.txt").write_text("发布 流程", encoding="utf-8")
    (src / "c.png").write_bytes(b"\x89PNG")
    skip = src / "node_modules"
    skip.mkdir()
    (skip / "d.md").write_text("skip", encoding="utf-8")

    base = ks.create_base("文档库")["base"]
    result = ks.import_into(base["id"], str(src))
    assert result["files"] == 2  # 只复制 a.md 与 sub/b.txt（png、node_modules 跳过）
    assert result["base"]["local"] is True
    target = Path(result["base"]["path"])
    assert target.relative_to(tmp_path / "data" / "knowledge")
    assert (target / "a.md").is_file()
    assert (target / "sub" / "b.txt").is_file()
    assert not (target / "c.png").exists()
    # 检索走本地副本，删掉源文件后仍然可用
    result_after = ks.search([target.as_posix()], "缓存 淘汰", top_k=3)
    assert result_after["results"]
    shutil.rmtree(src)
    assert not src.exists()


def test_import_into_append_merges(tmp_path, monkeypatch):
    monkeypatch.setattr(ks, "_PROJECT_ROOT", tmp_path)
    base = ks.create_base("追加库")["base"]
    src = tmp_path / "src"
    src.mkdir()
    (src / "a.md").write_text("旧内容", encoding="utf-8")
    (src / "c.md").write_text("c", encoding="utf-8")
    first = ks.import_into(base["id"], str(src))
    target = Path(first["base"]["path"])
    assert first["files"] == 2
    assert (target / "a.md").is_file() and (target / "c.md").is_file()

    # 追加：新增 b.md + 覆盖同名 a.md；既有的 c.md 应保留
    (src / "a.md").write_text("新内容", encoding="utf-8")
    (src / "b.md").write_text("b", encoding="utf-8")
    second = ks.import_into(base["id"], str(src))
    assert second["files"] == 3  # src 内含 a.md(覆盖)、b.md(新增)、c.md(重拷)
    assert "新内容" in (target / "a.md").read_text(encoding="utf-8")
    assert (target / "b.md").is_file()
    assert (target / "c.md").is_file(), "既有的不同名文件应保留"
    # 无残留临时目录
    leftovers = [p.name for p in ks.knowledge_dir().iterdir()]
    assert all(not n.startswith((".zip-", ".import-", ".old-")) for n in leftovers)


def test_import_into_zip(tmp_path, monkeypatch):
    monkeypatch.setattr(ks, "_PROJECT_ROOT", tmp_path)
    base = ks.create_base("zip库")["base"]
    raw = tmp_path / "raw"
    (raw / "x" / "y").mkdir(parents=True)
    (raw / "note.md").write_text("zip 内的 缓存", encoding="utf-8")
    (raw / "x" / "y" / "deep.txt").write_text("deep", encoding="utf-8")
    (raw / "img.png").write_bytes(b"\x89PNG")
    zip_path = tmp_path / "kb.zip"
    with zipfile.ZipFile(zip_path, "w") as zf:
        for f in [raw / "note.md", raw / "x" / "y" / "deep.txt", raw / "img.png"]:
            zf.write(f, f.relative_to(raw).as_posix())

    result = ks.import_into(base["id"], str(zip_path))
    target = Path(result["base"]["path"])
    assert (target / "note.md").is_file()
    assert (target / "x" / "y" / "deep.txt").is_file()
    assert not (target / "img.png").exists()


def test_import_into_single_file(tmp_path, monkeypatch):
    monkeypatch.setattr(ks, "_PROJECT_ROOT", tmp_path)
    base = ks.create_base("单文件库")["base"]
    file_path = tmp_path / "single.md"
    file_path.write_text("单文件 缓存 淘汰", encoding="utf-8")

    result = ks.import_into(base["id"], str(file_path))
    assert result["files"] == 1
    target = Path(result["base"]["path"])
    assert target.relative_to(tmp_path / "data" / "knowledge")
    assert (target / "single.md").is_file()
    # 检索走本地副本，删掉源文件后仍然可用
    assert ks.search([target.as_posix()], "单文件 缓存", top_k=3)["results"]
    file_path.unlink()
    assert not file_path.exists()


def test_import_into_bad_ext_fails(tmp_path, monkeypatch):
    monkeypatch.setattr(ks, "_PROJECT_ROOT", tmp_path)
    base = ks.create_base("坏后缀")["base"]
    file_path = tmp_path / "image.png"
    file_path.write_bytes(b"\x89PNG")
    with pytest.raises(ks.KnowledgeError) as exc:
        ks.import_into(base["id"], str(file_path))
    assert exc.value.code == "KNOWLEDGE_IMPORT_FAILED"


def test_import_into_no_text_fails(tmp_path, monkeypatch):
    monkeypatch.setattr(ks, "_PROJECT_ROOT", tmp_path)
    base = ks.create_base("空库")["base"]
    src = tmp_path / "src"
    src.mkdir()
    (src / "bin.dat").write_bytes(b"\x00\x01")
    with pytest.raises(ks.KnowledgeError) as exc:
        ks.import_into(base["id"], str(src))
    assert exc.value.code == "KNOWLEDGE_IMPORT_FAILED"


def test_import_into_missing_source_fails(tmp_path, monkeypatch):
    monkeypatch.setattr(ks, "_PROJECT_ROOT", tmp_path)
    base = ks.create_base("缺源")["base"]
    with pytest.raises(ks.KnowledgeError) as exc:
        ks.import_into(base["id"], str(tmp_path / "missing"))
    assert exc.value.code == "KNOWLEDGE_IMPORT_FAILED"


def test_import_into_unknown_base_fails(tmp_path, monkeypatch):
    monkeypatch.setattr(ks, "_PROJECT_ROOT", tmp_path)
    src = tmp_path / "src"
    src.mkdir()
    (src / "a.md").write_text("x", encoding="utf-8")
    with pytest.raises(ks.KnowledgeError) as exc:
        ks.import_into("kb_missing", str(src))
    assert exc.value.code == "KNOWLEDGE_BASE_NOT_FOUND"


def test_delete_base_purge_removes_local_copy(tmp_path, monkeypatch):
    monkeypatch.setattr(ks, "_PROJECT_ROOT", tmp_path)
    src = tmp_path / "src"
    src.mkdir()
    (src / "a.md").write_text("内容", encoding="utf-8")
    entry = ks.create_base("待删")["base"]
    ks.import_into(entry["id"], str(src))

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
