"""本地知识检索测试：只读扫描、中文二元组、路径限制与截断。"""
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
