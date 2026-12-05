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
