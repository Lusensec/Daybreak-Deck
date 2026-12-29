"""update_service 单测（GitHub 检查更新 + 仓库配置 config/update.json，set_root 隔离 + 假 HTTP）。"""
import json
import os
import sys
import tempfile
import unittest
import urllib.error

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

import bridge.update_service as us  # noqa: E402


class _IsolatedTestCase(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        us.set_root(self._tmp.name)

    def tearDown(self):
        self._tmp.cleanup()

    def _fake_http(self, releases_by_repo):
        """monkeypatch us._http_get_json：按 repo 返回 Release dict；404 仓库抛 HTTPError。"""
        def fake(url, timeout=15):
            repo = url.split("/repos/")[1].rsplit("/releases", 1)[0]
            if repo not in releases_by_repo:
                raise urllib.error.HTTPError(url, 404, "Not Found", None, None)
            return releases_by_repo[repo]
        orig = us._http_get_json
        us._http_get_json = fake
        self.addCleanup(setattr, us, "_http_get_json", orig)


class RepoConfigTest(_IsolatedTestCase):
    def test_default_empty(self):
        self.assertEqual(us.get_repo(), "")

    def test_save_roundtrip(self):
        us.save_repo("owner/repo")
        self.assertEqual(us.get_repo(), "owner/repo")
        with open(os.path.join(self._tmp.name, "config", "update.json"), encoding="utf-8") as f:
            self.assertEqual(json.load(f), {"repo": "owner/repo"})

    def test_save_clears_with_empty(self):
        us.save_repo("owner/repo")
        us.save_repo("   ")
        self.assertEqual(us.get_repo(), "")

    def test_invalid_format_rejected(self):
        for bad in ["not-a-repo", "a/b/c", "owner/名称", "/repo", "owner/"]:
            with self.assertRaises(us.UpdateError, msg=bad):
                us.save_repo(bad)

    def test_valid_formats(self):
        for good in ["owner/repo", "owner.v2/repo-x", "a_b/c_d"]:
            us.save_repo(good)
            self.assertEqual(us.get_repo(), good)

    def test_corrupt_file_raises(self):
        cfg = os.path.join(self._tmp.name, "config")
        os.makedirs(cfg, exist_ok=True)
        with open(os.path.join(cfg, "update.json"), "w", encoding="utf-8") as f:
            f.write("{broken")
        with self.assertRaises(us.UpdateError) as cm:
            us.get_repo()
        self.assertEqual(cm.exception.code, "UPDATE_CONFIG_CORRUPT")

    def test_source_default_and_roundtrip(self):
        self.assertEqual(us.get_source(), "github")
        us.save_source("gitee")
        self.assertEqual(us.get_source(), "gitee")
        us.save_repo("owner/repo")  # 保存仓库不应覆盖更新源
        with open(os.path.join(self._tmp.name, "config", "update.json"), encoding="utf-8") as f:
            self.assertEqual(json.load(f), {"source": "gitee", "repo": "owner/repo"})

    def test_invalid_source_rejected(self):
        with self.assertRaises(us.UpdateError) as cm:
            us.save_source("gitlab")
        self.assertEqual(cm.exception.code, "UPDATE_SOURCE_INVALID")


class CheckUpdateTest(_IsolatedTestCase):
    def test_newer_release_has_update(self):
        # “更新”标签相对 APP_VERSION 动态生成（版本升级后测试不失效）
        import re as _re
        nums = _re.findall(r"\d+", us.APP_VERSION) or ["0", "0", "0"]
        parts = nums + ["0"] * (3 - len(nums))
        newer = "v" + ".".join(parts[:2] + [str(int(parts[2]) + 1)])
        self._fake_http({"owner/repo": {"tag_name": newer, "name": newer.lstrip("v"),
                                         "html_url": f"https://github.com/owner/repo/releases/tag/{newer}",
                                         "published_at": "2026-11-02T00:00:00Z"}})
        r = us.check_update("owner/repo")
        self.assertTrue(r["has_update"])
        self.assertEqual(r["latest_version"], newer)
        self.assertEqual(r["local_version"], us.APP_VERSION)
        self.assertEqual(r["repo_url"], "https://github.com/owner/repo")

    def test_older_release_no_update(self):
        self._fake_http({"owner/repo": {"tag_name": "v1.1.1"}})
        self.assertFalse(us.check_update("owner/repo")["has_update"])

    def test_equal_release_no_update(self):
        self._fake_http({"owner/repo": {"tag_name": "v" + us.APP_VERSION}})
        self.assertFalse(us.check_update("owner/repo")["has_update"])

    def test_unparseable_tag_no_crash(self):
        self._fake_http({"owner/repo": {"tag_name": "weird-label"}})
        r = us.check_update("owner/repo")
        self.assertFalse(r["has_update"])
        self.assertEqual(r["latest_version"], "weird-label")

    def test_empty_repo_falls_back_to_default(self):
        """未配置仓库（入参空 + config 空）→ 回退内置 DEFAULT_REPO（前端已无仓库配置 UI）。"""
        release = {"tag_name": "v1.0.0", "html_url": "x"}
        self._fake_http({us.DEFAULT_REPO: release})
        r = us.check_update("")
        self.assertEqual(r["repo"], us.DEFAULT_REPO)
        self.assertFalse(r["has_update"])

    def test_saved_config_repo_wins_over_default(self):
        """已存配置（config/update.json）优先于内置默认。"""
        us.save_repo("owner/repo")
        release = {"tag_name": "v9.9.9"}
        self._fake_http({"owner/repo": release})
        r = us.check_update("")
        self.assertEqual(r["repo"], "owner/repo")
        self.assertTrue(r["has_update"])

    def test_404_gives_fetch_error(self):
        self._fake_http({})  # 仓库不在表里 → 404
        with self.assertRaises(us.UpdateError) as cm:
            us.check_update("ghost/repo")
        self.assertEqual(cm.exception.code, "UPDATE_FETCH_FAILED")
        self.assertIn("Release", cm.exception.message)

    def test_network_error_gives_fetch_error(self):
        def broken(url, timeout=15):
            raise urllib.error.URLError("connection refused")
        us._http_get_json = broken
        with self.assertRaises(us.UpdateError) as cm:
            us.check_update("owner/repo")
        self.assertEqual(cm.exception.code, "UPDATE_FETCH_FAILED")

    def test_gitee_source_switches_api_and_repo_url(self):
        self._fake_http({"owner/repo": {"tag_name": "v1.0.0"}})
        r = us.check_update("owner/repo", "gitee")
        self.assertEqual(r["source"], "gitee")
        self.assertEqual(r["repo_url"], "https://gitee.com/owner/repo")
        self.assertTrue(r["release_url"].startswith("https://gitee.com/owner/repo/releases/tag/"))

    def test_check_result_carries_installer_asset(self):
        """v3.1.48：check_update 同一次响应直接给出 installer_asset，前端无需二次调 API。"""
        release = {
            "tag_name": "v9.9.9",
            "assets": [
                {"name": "Daybreak-Deck-v9.9.9-win-x64.zip", "size": 1,
                 "browser_download_url": "https://github.com/o/r/releases/download/v9.9.9/a.zip"},
                {"name": "Daybreak-Deck-v9.9.9-win-setup.exe", "size": 2,
                 "browser_download_url": "https://github.com/o/r/releases/download/v9.9.9/setup.exe"},
            ],
        }
        self._fake_http({"owner/repo": release})
        r = us.check_update("owner/repo")
        self.assertEqual(r["installer_asset"]["name"], "Daybreak-Deck-v9.9.9-win-setup.exe")

    def test_check_result_installer_asset_none_without_installer(self):
        """Release 只有源码包等非安装包资产时，installer_asset 为 None（前端提示手动下载）。"""
        release = {"tag_name": "v9.9.9",
                   "assets": [{"name": "v9.9.9.zip", "size": 1,
                               "browser_download_url": "https://github.com/o/r/archive/refs/tags/v9.9.9.zip"}]}
        self._fake_http({"owner/repo": release})
        self.assertIsNone(us.check_update("owner/repo")["installer_asset"])


class InstallAssetTest(_IsolatedTestCase):
    """v2.2.4：程序内一键下载安装 —— 资产筛选 / 目标路径 / URL 校验（纯函数单测）。"""

    def test_pick_installer_asset(self):
        assets = [
            {"name": "Daybreak-Deck-v9.9.9-win-x64.zip", "size": 1,
             "download_url": "https://github.com/o/r/releases/download/v9.9.9/a.zip"},
            {"name": "Daybreak-Deck-v9.9.9-win-setup.exe", "size": 2,
             "download_url": "https://github.com/o/r/releases/download/v9.9.9/setup.exe"},
            {"name": "Daybreak-Deck-v9.9.9-mac-arm64.zip", "size": 3,
             "download_url": "https://github.com/o/r/releases/download/v9.9.9/m.zip"},
        ]
        picked = us.pick_installer_asset(assets)
        self.assertIsNotNone(picked)
        self.assertEqual(picked["name"], "Daybreak-Deck-v9.9.9-win-setup.exe")

    def test_pick_installer_asset_rejects_bad_url(self):
        assets = [{"name": "x-win-setup.exe", "download_url": "http://evil.com/x.exe"}]
        self.assertIsNone(us.pick_installer_asset(assets))

    def test_pick_installer_asset_legacy_lumen_prefix(self):
        """后缀通配不写死品牌前缀：v3.2.7 Lumen 时期的旧包名 Lumen-*-win-setup.exe 仍兼容。"""
        assets = [
            {"name": "Lumen-v3.2.7-win-x64.zip", "size": 1,
             "download_url": "https://github.com/o/r/releases/download/v3.2.7/a.zip"},
            {"name": "Lumen-v3.2.7-win-setup.exe", "size": 2,
             "download_url": "https://github.com/o/r/releases/download/v3.2.7/setup.exe"},
        ]
        picked = us.pick_installer_asset(assets)
        self.assertIsNotNone(picked)
        self.assertEqual(picked["name"], "Lumen-v3.2.7-win-setup.exe")

    def test_pick_installer_asset_none(self):
        self.assertIsNone(us.pick_installer_asset([]))
        self.assertIsNone(us.pick_installer_asset(None))

    def test_installer_dest_uses_updates_dir(self):
        dest = us.installer_dest("../../evil-win-setup.exe")
        self.assertTrue(dest.replace("\\", "/").endswith("/updates/evil-win-setup.exe"))

    def test_download_rejects_non_github_url(self):
        with self.assertRaises(us.UpdateError) as cm:
            us._http_download_file("http://evil.com/x.exe", os.path.join(self._tmp.name, "x.exe"), lambda *_: None)
        self.assertEqual(cm.exception.code, "UPDATE_URL_INVALID")
        with self.assertRaises(us.UpdateError) as cm:
            us._http_download_file("https://evil.com/x.exe", os.path.join(self._tmp.name, "x.exe"), lambda *_: None)
        self.assertEqual(cm.exception.code, "UPDATE_URL_INVALID")

    def test_download_rejects_non_installer(self):
        with self.assertRaises(us.UpdateError) as cm:
            us.download_installer({"name": "foo.zip", "download_url": "https://github.com/a/b/x.zip"})
        self.assertEqual(cm.exception.code, "UPDATE_ASSET_INVALID")


if __name__ == "__main__":
    unittest.main()
