import email.message
import io
import socket
import threading
import urllib.error

import pytest

from bridge import agent_service, workflow_service


class _FakeResponse:
    def __init__(self, body: bytes, headers=None, status=200,
                 url="https://example.com/api"):
        self._body = body
        self._offset = 0
        self.headers = headers or {}
        self._status = status
        self._url = url
        self.closed = False

    def getcode(self):
        return self._status

    def geturl(self):
        return self._url

    def read(self, size=-1):
        if self._offset >= len(self._body):
            return b""
        if size is None or size < 0:
            chunk = self._body[self._offset:]
            self._offset = len(self._body)
            return chunk
        chunk = self._body[self._offset:self._offset + size]
        self._offset += len(chunk)
        return chunk

    def close(self):
        self.closed = True


class _FakeOpener:
    def __init__(self, response=None, error=None):
        self.response = response
        self.error = error

    def open(self, req, timeout=None):
        if self.error is not None:
            raise self.error
        return self.response


def _public_dns(host, port, **kwargs):
    return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", port))]


def _patch_opener(monkeypatch, response=None, error=None):
    opener = _FakeOpener(response, error)
    monkeypatch.setattr(agent_service.urllib.request, "build_opener",
                        lambda *args, **kwargs: opener)
    return opener


def test_http_schema_is_exposed(monkeypatch):
    entries = agent_service._build_tools(["builtin:http_request"])
    assert entries[0]["builtin"] == "http_request"
    schema = entries[0]["schema"]["function"]
    assert schema["name"] == "http_request"
    assert schema["parameters"]["required"] == ["url"]


@pytest.mark.parametrize("ip", [
    "127.0.0.1", "10.0.0.1", "192.168.1.10", "169.254.169.254",
    "100.64.0.1", "0.0.0.0", "::1", "fe80::1", "fc00::1",
])
def test_http_check_ip_blocks_non_global(ip):
    with pytest.raises(RuntimeError):
        agent_service._http_check_ip(ip)


def test_http_check_ip_allows_public():
    agent_service._http_check_ip("8.8.8.8")
    agent_service._http_check_ip("2606:4700:4700::1111")


@pytest.mark.parametrize("url", [
    "ftp://example.com/file",
    "file:///etc/passwd",
    "http://user:pass@example.com/",
    "http://localhost/",
    "http://metadata.google.internal/",
])
def test_http_validate_url_blocks_unsafe(url):
    with pytest.raises(RuntimeError):
        agent_service._http_validate_url(url)


def test_http_validate_url_blocks_private_dns(monkeypatch):
    monkeypatch.setattr(socket, "getaddrinfo", lambda *a, **k: [
        (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("192.168.1.10", 80))
    ])
    with pytest.raises(RuntimeError):
        agent_service._http_validate_url("http://example.com/")


def test_http_request_returns_json(monkeypatch, tmp_path):
    monkeypatch.setattr(socket, "getaddrinfo", _public_dns)
    response = _FakeResponse(
        b'{"ok": true}',
        headers={"Content-Type": "application/json; charset=utf-8"},
    )
    _patch_opener(monkeypatch, response)

    result = agent_service._builtin_http_request(
        {"url": "https://example.com/api"}, 10, threading.Event(), tmp_path)

    assert result["status"] == 200
    assert result["ok"] is True
    assert result["content_type"] == "application/json"
    assert result["body"] == '{"ok": true}'
    assert result["truncated"] is False
    assert response.closed is True


def test_http_request_extracts_html_text(monkeypatch, tmp_path):
    monkeypatch.setattr(socket, "getaddrinfo", _public_dns)
    html = (b"<html><head><title>t</title>"
            b"<style>.x{color:red}</style>"
            b"<script>var leak=1;</script></head>"
            b"<body><h1>\xe6\xa0\x87\xe9\xa2\x98</h1>"
            b"<p>\xe7\xac\xac\xe4\xb8\x80\xe6\xae\xb5</p>"
            b"<ul><li>a</li><li>b</li></ul></body></html>")
    _patch_opener(monkeypatch, _FakeResponse(
        html, headers={"Content-Type": "text/html; charset=utf-8"}))

    result = agent_service._builtin_http_request(
        {"url": "https://example.com/page"}, 10, threading.Event(), tmp_path)

    assert result["body_format"] == "html_text"
    text = result["body"]
    # 正文保留，脚本/样式不出现
    assert "标题" in text and "第一段" in text
    assert "leak" not in text and "color:red" not in text
    assert "var leak" not in text


def test_html_to_text_collapses_whitespace():
    out = agent_service._html_to_text(
        "<div><p>a</p><p>b</p><script>x</script><div>c</div></div>")
    lines = [ln for ln in out.splitlines() if ln.strip()]
    # 顺序保留、脚本内容剔除、无首尾空行
    assert lines == ["a", "b", "c"]
    assert not out.startswith("\n") and not out.endswith("\n")


def test_http_request_truncates_large_body(monkeypatch, tmp_path):
    monkeypatch.setattr(socket, "getaddrinfo", _public_dns)
    body = b"a" * (agent_service._HTTP_MAX_BYTES + 10)
    _patch_opener(monkeypatch, _FakeResponse(
        body, headers={"Content-Type": "text/plain"}))

    result = agent_service._builtin_http_request(
        {"url": "https://example.com/big"}, 10, threading.Event(), tmp_path)

    assert result["truncated"] is True
    assert len(result["body"]) == agent_service._HTTP_MAX_BYTES


def test_http_request_saves_binary(monkeypatch, tmp_path):
    monkeypatch.setattr(socket, "getaddrinfo", _public_dns)
    _patch_opener(monkeypatch, _FakeResponse(
        b"\x89PNG\r\n\x1a\n", headers={"Content-Type": "image/png"}))

    result = agent_service._builtin_http_request(
        {"url": "https://example.com/logo.png"}, 10,
        threading.Event(), tmp_path)

    assert result["saved_path"].startswith(str(tmp_path))
    assert result["relative_path"].startswith("http/")
    assert result["size"] == 8


def test_http_request_keeps_error_response(monkeypatch, tmp_path):
    monkeypatch.setattr(socket, "getaddrinfo", _public_dns)
    headers = email.message.Message()
    headers["Content-Type"] = "text/plain"
    error = urllib.error.HTTPError(
        "https://example.com/missing", 404, "Not Found",
        headers, io.BytesIO(b"missing"))
    _patch_opener(monkeypatch, error=error)

    result = agent_service._builtin_http_request(
        {"url": "https://example.com/missing"}, 10,
        threading.Event(), tmp_path)

    assert result["status"] == 404
    assert result["ok"] is False
    assert result["body"] == "missing"


def test_http_redirect_to_private_is_blocked():
    with pytest.raises(RuntimeError):
        agent_service._SafeRedirectHandler().redirect_request(
            None, None, 302, "Found", {}, "http://127.0.0.1/")


def test_http_request_cancel(monkeypatch, tmp_path):
    monkeypatch.setattr(socket, "getaddrinfo", _public_dns)
    event = threading.Event()
    event.set()
    with pytest.raises(agent_service.AgentError) as exc:
        agent_service._builtin_http_request(
            {"url": "https://example.com/"}, 10, event, tmp_path)
    assert exc.value.code == "NODE_CANCELLED"


def test_http_headers_are_masked_in_logs():
    masked = workflow_service._mask_secrets({
        "headers": {
            "Authorization": "Bearer secret",
            "Cookie": "sid=1",
            "X-Api-Key": "key",
            "Accept": "application/json",
        },
    })
    assert masked["headers"]["Authorization"] == "***"
    assert masked["headers"]["Cookie"] == "***"
    assert masked["headers"]["X-Api-Key"] == "***"
    assert masked["headers"]["Accept"] == "application/json"
