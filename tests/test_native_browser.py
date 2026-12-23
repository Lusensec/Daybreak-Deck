"""bridge.native_browser —— 参数校验与无窗口场景的错误码（不涉及实际 WebView2）。"""
import pytest

from bridge import native_browser as nb


def test_available_returns_bool():
    assert isinstance(nb.available(), bool)


def test_norm_rect_valid():
    assert nb._norm_rect({"x": 10, "y": 20, "width": 300, "height": 200}) == (
        10.0,
        20.0,
        300.0,
        200.0,
    )


@pytest.mark.parametrize("rect", [{}, {"width": 0, "height": 10}, {"width": 10, "height": 0}])
def test_norm_rect_invalid(rect):
    with pytest.raises(nb.NativeBrowserError) as e:
        nb._norm_rect(rect)
    assert e.value.code == "BROWSER_BAD_RECT"


def test_attach_requires_tab_and_url():
    with pytest.raises(nb.NativeBrowserError) as e:
        nb.attach("", "https://example.com", {"width": 100, "height": 100})
    assert e.value.code == "BROWSER_BAD_TAB"

    with pytest.raises(nb.NativeBrowserError) as e2:
        nb.attach("t1", "", {"width": 100, "height": 100})
    assert e2.value.code == "BROWSER_BAD_URL"


def test_attach_without_window_raises():
    """测试进程没有 pywebview 主窗口：Windows 上是 NO_WINDOW，其它平台是 UNSUPPORTED。"""
    with pytest.raises(nb.NativeBrowserError) as e:
        nb.attach("t1", "https://example.com", {"x": 0, "y": 0, "width": 100, "height": 100})
    assert e.value.code in ("BROWSER_NO_WINDOW", "BROWSER_UNSUPPORTED")


def test_browser_args_stable_across_calls(monkeypatch):
    """同配置下启动参数必须完全一致（带 per-host 变化参数会导致同 UDF 第二套环境 0x8007139F）。"""
    monkeypatch.setattr(nb, "_pac_url", lambda: "http://127.0.0.1:48765/proxy.pac")
    a1 = nb._browser_args()
    a2 = nb._browser_args()
    assert a1 == a2
    assert "--proxy-pac-url=http://127.0.0.1:48765/proxy.pac" in a1
    assert "?v=" not in a1


def test_browser_args_without_proxy(monkeypatch):
    monkeypatch.setattr(nb, "_pac_url", lambda: "")
    args = nb._browser_args()
    assert "--proxy-pac-url" not in args
    assert args == nb._EXTRA_BROWSER_ARGS


def test_env_key_normalizes_path():
    k1 = nb._env_key("data/browser-webview2")
    k2 = nb._env_key("data\\browser-webview2")
    assert k1 == k2
    assert nb._env_key(k1) == k1  # 幂等（已是规范化绝对路径）


def test_release_env_drops_cache_when_last_host_closes():
    key = nb._env_key("data/unit-test-profile-env")
    ref = nb._EnvRef(object())
    ref.hosts = 2
    nb._ENVS[key] = ref
    try:
        nb._release_env(key, ref)
        assert nb._ENVS.get(key) is ref  # 还有宿主持有 → 保留
        nb._release_env(key, ref)
        assert key not in nb._ENVS  # 最后一个宿主释放 → 丢弃缓存
    finally:
        nb._ENVS.pop(key, None)
